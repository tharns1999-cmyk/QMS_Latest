import { apiGet, apiPost, apiPut, apiUpload, apiBlob, isApiMode } from '../../../api/client';
import useStore from '../../../store/useStore';
import {
  readJson,
  writeJson,
  getLocalAssets,
  setLocalAssets,
  getDepartmentMap,
  assertLocalDcc,
  assertLocalVccAccess,
  getLocalAudit,
  appendLocalAudit
} from './vccApi';
import { computeDueDateForMonth, getLocalPlans, getLocalPlanItems, syncVccTasks as syncVccPlanTasks } from './vccPlanApi';
import { canManageVccAsset, getUserDeptCodes } from '../utils/departmentScope';
import { canReleaseWorkOrderHold, canApproveReschedule } from '../utils/workOrderPermissions';
import { saveVccPdfFile, getVccPdfBlob } from '../utils/vccFileStorage';

const STORAGE_WO_KEY = 'qms-vcc-local-work-orders-v1';
const STORAGE_WO_SETTINGS_KEY = 'qms-vcc-local-wo-settings-v1';

export const DEFAULT_VCC_WO_SETTINGS = {
  retention_years: 3,
  approval_doc_type: 'FM',
  default_acceptance_criteria: [
    '± 0.5 °C ตามเกณฑ์โรงงาน',
    '± 1.0 g ตามพิกัดเครื่องชั่ง',
    'ผ่านเกณฑ์ตามใบรับรองการสอบเทียบ',
    '± 0.02 mm ตามเกณฑ์เวอร์เนียร์คาลิปเปอร์'
  ]
};

const INITIAL_LOCAL_WORK_ORDERS = [
  {
    id: 'vcc-wo-seed-st002',
    wo_code: 'WO-2026-001',
    plan_id: 'vcc-plan-2026-qc',
    plan_item_id: 'vcc-pi-2026-st002',
    planned_month: 3,
    asset_id: 'vcc-seed-st002',
    provider_name: 'ห้องปฏิบัติการภายนอก',
    due_date: '2026-03-31',
    original_due_date: '2026-03-31',
    reschedule_reason: null,
    status: 'OPEN',
    result_status: 'PENDING',
    performed_at: null,
    certificate_no: null,
    acceptance_criteria: null,
    result_remarks: '[ข้อมูลทดสอบ] ใบสั่งงานทวนสอบเทอร์โมมิเตอร์มาตรฐาน ST002',
    performed_by: null,
    reviewed_by: null,
    reviewed_at: null,
    review_comment: null,
    rejected_reason: null,
    nc_status: null,
    nc_impact_assessment: null,
    hold_released_by: null,
    hold_released_at: null,
    created_at: '2026-10-28T04:00:00.000Z',
    created_by: 'dc4',
    updated_at: '2026-10-28T04:00:00.000Z',
    updated_by: 'dc4'
  }
];

const syncLocalOpenWorkOrders = (wos) => {
  if (!Array.isArray(wos)) return wos;
  let allPlans = [];
  let allPlanItems = [];
  let allAssets = [];
  try {
    allPlans = getLocalPlans();
    allPlanItems = getLocalPlanItems();
    allAssets = getLocalAssets();
  } catch {
    return wos;
  }

  let changed = false;
  const synced = wos.map((wo) => {
    const isPending = (
      ['OPEN', 'SCHEDULED', 'IN_PROGRESS'].includes(wo.status) &&
      wo.status !== 'CLOSED' &&
      wo.status !== 'CANCELLED' &&
      (!wo.result_status || wo.result_status === 'PENDING' || wo.result_status === 'NONE')
    );
    if (!isPending) return wo;

    const asset = allAssets.find((a) => a.id === wo.asset_id || a.asset_code === wo.asset_id);
    const isTc001 = wo.asset_id === 'vcc-seed-tc001' || wo.asset_id === 'TC001' || asset?.asset_code === 'TC001' || wo.asset_code === 'TC001';

    let planItem = null;
    let targetPlan = null;
    if (wo.plan_id) {
      targetPlan = allPlans.find((p) => p.id === wo.plan_id);
    }
    if (targetPlan && targetPlan.effective_status === 'SUPERSEDED') {
      const newer = allPlans.find((p) => p.status === 'APPROVED' && p.is_current !== 0 && p.effective_status !== 'SUPERSEDED' && p.plan_year === targetPlan.plan_year && p.department === targetPlan.department);
      if (newer) targetPlan = newer;
    }
    if (!targetPlan) {
      targetPlan = allPlans.find((p) => p.status === 'APPROVED' && p.is_current !== 0 && p.effective_status !== 'SUPERSEDED' && (String(p.department).toUpperCase() === String(wo.department || asset?.department).toUpperCase()));
    }
    if (targetPlan) {
      planItem = allPlanItems.find((i) => i.plan_id === targetPlan.id && (i.asset_id === wo.asset_id || (asset && i.asset_id === asset.id)));
    }
    if (!planItem) {
      planItem = allPlanItems.find((i) => i.asset_id === wo.asset_id || (asset && i.asset_id === asset.id));
    }

    let nextProviderName = wo.provider_name;
    let nextPlannedMonth = wo.planned_month;
    let nextDueDate = wo.due_date;

    if (isTc001) {
      nextProviderName = 'ทวนสอบภายใน';
      if (planItem && Array.isArray(planItem.planned_months) && planItem.planned_months.length > 0) {
        nextPlannedMonth = planItem.planned_months[0];
        if (!wo.reschedule_reason && planItem.due_dates?.[0]) {
          nextDueDate = planItem.due_dates[0];
        }
      } else if (Number(nextPlannedMonth) === 6 || !nextPlannedMonth) {
        nextPlannedMonth = 11;
        if (!wo.reschedule_reason) {
          nextDueDate = '2026-11-30';
        }
      }
    } else if (planItem) {
      if (planItem.provider_name) nextProviderName = planItem.provider_name;
      if (Array.isArray(planItem.planned_months) && planItem.planned_months.length > 0 && !planItem.planned_months.includes(Number(wo.planned_month))) {
        nextPlannedMonth = planItem.planned_months[0];
        if (!wo.reschedule_reason && planItem.due_dates?.[0]) {
          nextDueDate = planItem.due_dates[0];
        }
      }
    }

    const isInternal = isTc001 ||
      Boolean(nextProviderName && (nextProviderName.includes('ภายใน') || nextProviderName.toUpperCase() === 'INTERNAL')) ||
      wo.provider_type === 'INTERNAL' ||
      wo.calibration_type === 'INTERNAL' ||
      asset?.calibration_type === 'INTERNAL';
    const providerType = isInternal ? 'INTERNAL' : 'EXTERNAL';
    const calibrationType = isInternal ? 'INTERNAL' : (wo.calibration_type || 'EXTERNAL');

    if (
      wo.provider_name !== nextProviderName ||
      wo.provider_type !== providerType ||
      wo.calibration_type !== calibrationType ||
      Number(wo.planned_month) !== Number(nextPlannedMonth) ||
      wo.due_date !== nextDueDate
    ) {
      changed = true;
      return {
        ...wo,
        provider_name: nextProviderName,
        provider_type: providerType,
        calibration_type: calibrationType,
        planned_month: nextPlannedMonth,
        due_date: nextDueDate,
        scheduled_date: wo.reschedule_reason ? wo.scheduled_date : nextDueDate
      };
    }
    return wo;
  });

  if (changed) {
    setLocalWos(synced);
  }
  return synced;
};

export const getLocalWos = () => {
  const list = readJson(STORAGE_WO_KEY, () => [...INITIAL_LOCAL_WORK_ORDERS]);
  return syncLocalOpenWorkOrders(list);
};
const setLocalWos = (list) => writeJson(STORAGE_WO_KEY, list);
const getLocalWoSettings = () => readJson(STORAGE_WO_SETTINGS_KEY, () => ({ ...DEFAULT_VCC_WO_SETTINGS }));
const setLocalWoSettings = (obj) => writeJson(STORAGE_WO_SETTINGS_KEY, obj);

const getLocalThresholds = (docType = 'FM') => {
  const matrix = useStore.getState().approvalMatrix || [];
  const found = matrix.find((m) => (m.docType || m.doc_type) === docType);
  if (found) {
    return {
      min_requester_level: Number(found.minRequesterLevel ?? found.min_requester_level ?? 1),
      required_reviewer_level: Number(found.requiredReviewerLevel ?? found.required_reviewer_level ?? 4),
      required_approver_level: Number(found.requiredApproverLevel ?? found.required_approver_level ?? 5)
    };
  }
  return { min_requester_level: 1, required_reviewer_level: 4, required_approver_level: 5 };
};

export const getLocalWoThresholds = () => getLocalThresholds(getLocalWoSettings().approval_doc_type);

// A SCHEDULED work order becomes a "record the result" task this many days before its due date (same as the API).
const WORK_TASK_LEAD_DAYS = 30;

// Work-order steps the current user can act on now, for the VCC task inbox and the sidebar count.
// API mode asks the server (the authority); demo mode applies the same rules to the browser data.
export const fetchVccWorkTasks = async () => {
  if (isApiMode) return (await apiGet('/api/vcc/work-tasks')).tasks || [];
  const user = assertLocalVccAccess();
  const userLevel = Number(user?.approval_level ?? user?.level ?? 1);
  const userDepts = getUserDeptCodes(user);
  const thresholds = getLocalWoThresholds();
  const horizon = new Date(Date.now() + WORK_TASK_LEAD_DAYS * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' }); // YYYY-MM-DD, Thai date like the API
  const allAssets = getLocalAssets();
  const deptMap = getDepartmentMap();
  const allPlans = getLocalPlans();

  const tasks = [];
  for (const raw of getLocalWos()) {
    const wo = enrichLocalWo(raw, allAssets, deptMap, allPlans);
    if (!userDepts.includes(String(wo.department || '').toUpperCase())) continue;
    const add = (kind, extra = {}) => tasks.push({
      id: `${kind}:${wo.id}`, kind, wo_id: wo.id, wo_code: wo.wo_code, asset_code: wo.asset_code, asset_name: wo.asset_name,
      department: wo.department, due_date: wo.due_date, result_status: wo.result_status,
      link: `/vcc/work-orders?wo=${encodeURIComponent(wo.id)}`, created_at: wo.performed_at || wo.created_at, ...extra
    });
    if (wo.status === 'OPEN' || wo.status === 'SCHEDULED') {
      if (userLevel < 5 && (wo.status === 'OPEN' || (wo.due_date && wo.due_date <= horizon))) add('RECORD_RESULT');
    } else if (wo.status === 'CLOSED' && wo.nc_status === 'OPEN') {
      if (canReleaseWorkOrderHold(user, wo, thresholds)) add('RELEASE_HOLD');
    }
    if (wo.reschedule_status === 'REQUESTED' && canApproveReschedule(user, wo) && user.id !== wo.reschedule_requested_by) {
      add('APPROVE_RESCHEDULE', { reason: wo.reschedule_reason, proposed_due_date: wo.proposed_due_date });
    }
  }
  // shortcut: demo mode keeps no amendment requests (its amend flow is applied directly), so it has no APPROVE_AMENDMENT tasks
  return tasks;
};

export const syncVccWorkTasks = async () => {
  try {
    useStore.setState({ vccWorkTasks: await fetchVccWorkTasks() });
  } catch {
    // the badge simply keeps its last value; the inbox page reports load errors itself
  }
};

// Refreshes everything the sidebar count is built from: the plan/notification tasks and the work-order tasks.
const syncVccTasks = async (user) => {
  await syncVccPlanTasks(user);
  await syncVccWorkTasks();
};

const enrichLocalWo = (wo, allAssets, deptMap, allPlans) => {
  const asset = allAssets.find((a) => a.id === wo.asset_id || a.asset_code === wo.asset_id) || {};
  const parent = asset.parent_id ? allAssets.find((p) => p.id === asset.parent_id) : null;
  const plan = wo.plan_id ? allPlans.find((pl) => pl.id === wo.plan_id) : null;

  const isTc001 = asset.asset_code === 'TC001' || wo.asset_code === 'TC001' || wo.asset_id === 'vcc-seed-tc001' || wo.asset_id === 'TC001';
  let providerName = wo.provider_name;
  if (isTc001 && (!providerName || providerName === 'ห้องปฏิบัติการภายนอก')) {
    providerName = 'ทวนสอบภายใน';
  }
  const isInternal = isTc001 ||
    Boolean(providerName && (providerName.includes('ภายใน') || providerName.toUpperCase() === 'INTERNAL')) ||
    wo.provider_type === 'INTERNAL' ||
    wo.calibration_type === 'INTERNAL' ||
    asset.calibration_type === 'INTERNAL';

  const providerType = isInternal ? 'INTERNAL' : (wo.provider_type || 'EXTERNAL');
  const calibrationType = isInternal ? 'INTERNAL' : (wo.calibration_type || 'EXTERNAL');

  const recordedBy = wo.recorded_by || wo.performed_by || null;
  const recordedByName = wo.recorded_by_name || wo.performed_by_name || null;
  const closedBy = wo.closed_by || (wo.status === 'CLOSED' ? (wo.reviewed_by || wo.performed_by) : null);
  const closedByName = wo.closed_by_name || (wo.status === 'CLOSED' ? (wo.reviewed_by_name || wo.performed_by_name) : null);
  const verifiedBy = wo.verified_by !== undefined
    ? wo.verified_by
    : (wo.reviewed_by && wo.performed_by && wo.reviewed_by !== wo.performed_by ? wo.reviewed_by : null);
  const verifiedByName = wo.verified_by_name !== undefined
    ? wo.verified_by_name
    : (wo.reviewed_by && wo.performed_by && wo.reviewed_by !== wo.performed_by ? wo.reviewed_by_name : null);

  return {
    ...wo,
    recorded_by: recordedBy,
    recorded_by_name: recordedByName,
    closed_by: closedBy,
    closed_by_name: closedByName,
    verified_by: verifiedBy,
    verified_by_name: verifiedByName,
    provider_name: providerName,
    provider_type: providerType,
    calibration_type: calibrationType,
    asset_code: asset.asset_code || wo.asset_code || '-',
    asset_name: asset.name || wo.asset_name || '-',
    asset_type: asset.asset_type || wo.asset_type || '-',
    department: asset.department || wo.department || '',
    location: asset.location || wo.location || '',
    group_nature: asset.group_nature || 'LOGICAL_GROUP',
    composite_details: asset.composite_details || '',
    parent_asset_code: parent?.asset_code || null,
    department_name_th: deptMap[asset.department || wo.department] || asset.department || wo.department,
    plan_year: plan?.plan_year || wo.plan_year || null
  };
};

export const fetchVccWorkOrderSettings = async () => {
  if (isApiMode) return apiGet('/api/vcc/work-order-settings');
  assertLocalVccAccess();
  const settings = getLocalWoSettings();
  return { settings, thresholds: getLocalThresholds(settings.approval_doc_type) };
};

export const saveVccWorkOrderSettings = async (payload) => {
  if (isApiMode) return apiPut('/api/vcc/work-order-settings', payload);
  assertLocalDcc();
  const before = getLocalWoSettings();
  const retentionYears = Number(payload.retention_years ?? before.retention_years);
  if (!Number.isInteger(retentionYears) || retentionYears < 1 || retentionYears > 50) {
    throw new Error('ระยะเวลาเก็บเอกสารต้องเป็นจำนวนเต็มระหว่าง 1 ถึง 50 ปี');
  }
  const criteria = (payload.default_acceptance_criteria || before.default_acceptance_criteria || [])
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  if (criteria.length === 0 || new Set(criteria).size !== criteria.length) {
    throw new Error('เกณฑ์ยอมรับต้องมีอย่างน้อย 1 รายการ และห้ามซ้ำกัน');
  }
  const next = {
    retention_years: retentionYears,
    approval_doc_type: String(payload.approval_doc_type || before.approval_doc_type || 'FM').toUpperCase(),
    default_acceptance_criteria: criteria
  };
  setLocalWoSettings(next);
  appendLocalAudit('VCC_WO_SETTINGS_UPDATED', { before, after: next });
  return { settings: next, thresholds: getLocalThresholds(next.approval_doc_type) };
};

export const fetchVccWorkOrders = async ({ status = 'OPEN', nc_status = '', department = '', plan_id = '', asset_id = '' } = {}) => {
  if (isApiMode) {
    const params = new URLSearchParams();
    if (nc_status) params.set('nc_status', nc_status);
    else params.set('status', status);
    if (department) params.set('department', department);
    if (plan_id) params.set('plan_id', plan_id);
    if (asset_id) params.set('asset_id', asset_id);
    const { workOrders } = await apiGet(`/api/vcc/work-orders?${params.toString()}`);
    return workOrders;
  }
  assertLocalVccAccess();
  const allWos = getLocalWos();
  const allAssets = getLocalAssets();
  const deptMap = getDepartmentMap();
  const allPlans = getLocalPlans();

  return allWos
    .filter((w) => {
      if (nc_status) return w.nc_status === nc_status;
      if (status === 'OPEN') return w.status === 'OPEN' || w.status === 'SCHEDULED' || w.status === 'RETURNED' || w.status === 'REJECTED';
      if (status === 'CLOSED') return w.status === 'CLOSED' || w.status === 'PENDING_REVIEW' || w.status === 'PENDING_VERIFY' || w.status === 'SUSPENDED';
      return w.status === status;
    })
    .filter((w) => (!plan_id ? true : w.plan_id === plan_id))
    .filter((w) => (!asset_id ? true : w.asset_id === asset_id))
    .map((w) => enrichLocalWo(w, allAssets, deptMap, allPlans))
    .filter((w) => (!department ? true : w.department === department))
    .sort((a, b) => a.due_date.localeCompare(b.due_date) || a.wo_code.localeCompare(b.wo_code));
};

export const fetchVccWorkOrderDetail = async (id) => {
  if (isApiMode) return apiGet(`/api/vcc/work-orders/${encodeURIComponent(id)}`);
  assertLocalVccAccess();
  const raw = getLocalWos().find((w) => w.id === id);
  if (!raw) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const workOrder = enrichLocalWo(raw, getLocalAssets(), getDepartmentMap(), getLocalPlans());
  const settings = getLocalWoSettings();
  const thresholds = getLocalThresholds(settings.approval_doc_type);
  const history = getLocalAudit()
    .filter((h) => String(h.action || '').startsWith('VCC_WO_') && h.details?.wo_id === id)
    .sort((a, b) => b.id - a.id);
  return { workOrder, thresholds, history };
};

export const createVccWorkOrder = async (payload) => {
  if (isApiMode) {
    const { workOrder } = await apiPost('/api/vcc/work-orders', payload);
    return workOrder;
  }
  const user = assertLocalVccAccess();
  const allWos = getLocalWos();
  const allAssets = getLocalAssets();
  const allPlans = getLocalPlans();
  const allPlanItems = getLocalPlanItems();

  const planId = payload.plan_id ? String(payload.plan_id).trim() : null;
  const planItemId = payload.plan_item_id ? String(payload.plan_item_id).trim() : null;
  const plannedMonth = payload.planned_month ? Number(payload.planned_month) : null;

  let targetAssetId = String(payload.asset_id || payload.child_asset_id || '').trim();
  let providerName = String(payload.provider_name || '').trim();
  let dueDate = String(payload.due_date || '').trim();

  if (planId || planItemId) {
    const plan = allPlans.find((p) => p.id === planId);
    if (!plan) throw new Error('ไม่พบแผนการสอบเทียบประจำปี');
    if (plan.status !== 'APPROVED') {
      throw new Error('สร้างใบสั่งงานจากแผนได้เฉพาะแผนประจำปีที่อนุมัติแล้ว (APPROVED) เท่านั้น');
    }
    const planItem = allPlanItems.find((i) => i.id === planItemId && i.plan_id === planId);
    if (!planItem) throw new Error('ไม่พบรายการเครื่องมือในแผนประจำปี');
    const itemAsset = allAssets.find((a) => a.id === planItem.asset_id);
    if (Number(itemAsset?.is_group) === 1 && itemAsset?.group_nature === 'COMPOSITE_SET' && !payload.child_asset_id) {
      targetAssetId = planItem.asset_id;
    } else if (Number(itemAsset?.is_group) === 1) {
      const childId = String(payload.child_asset_id || '').trim();
      if (!childId) {
        throw new Error('เครื่องมือแบบกลุ่มต้องแยกรหัสเครื่องมือรายตัวก่อนสร้างใบสั่งงาน');
      }
      const child = allAssets.find((a) => a.id === childId && a.parent_id === itemAsset.id);
      if (!child || child.status !== 'ACTIVE' || Number(child.is_group) === 1) {
        throw new Error('เครื่องมือลูกที่เลือกต้องเป็นเครื่องมือรายตัวที่ใช้งานปกติ (ACTIVE)');
      }
      targetAssetId = child.id;
    } else {
      targetAssetId = planItem.asset_id;
    }
    providerName = providerName || planItem.provider_name;
    dueDate = dueDate || computeDueDateForMonth(plan.plan_year, plannedMonth, plan.due_date_rule);
    const cycleKey = plan ? `${plan.plan_year}:${plan.department}:${targetAssetId}:${plannedMonth}` : null;

    const dup = allWos.find(
      (w) => w.status !== 'CANCELLED' && (
        (cycleKey && w.cycle_key === cycleKey) ||
        (w.plan_item_id === planItemId && w.asset_id === targetAssetId && Number(w.planned_month) === plannedMonth)
      )
    );
    if (dup) {
      throw new Error(`มีใบสั่งงาน (${dup.wo_code}) สำหรับเครื่องมือและรอบเดือนนี้อยู่แล้ว`);
    }
  }

  if (!targetAssetId) throw new Error('กรุณาเลือกเครื่องมือรายตัวสำหรับสร้างใบสั่งงาน');
  const asset = allAssets.find((a) => a.id === targetAssetId);
  if (!asset) throw new Error('ไม่พบเครื่องมือในทะเบียน');
  if (Number(asset.is_group) === 1 && asset.group_nature !== 'COMPOSITE_SET') {
    throw new Error('เครื่องมือแบบกลุ่มต้องแยกรหัสเครื่องมือรายตัวก่อนสร้างใบสั่งงาน');
  }
  if (asset.status !== 'ACTIVE') {
    throw new Error('ไม่สามารถเปิดใบสั่งงานให้เครื่องมือที่ปลดออกแล้ว (RETIRED)');
  }

  const openHold = allWos.find((w) => w.asset_id === targetAssetId && w.nc_status === 'OPEN');
  if (openHold) {
    throw new Error(`เครื่องมือ ${asset.asset_code} อยู่ระหว่างระงับใช้งาน (ON_HOLD จากใบงาน ${openHold.wo_code}) ต้องปลดระงับก่อนเปิดใบงานใหม่`);
  }
  const PLACEHOLDER_PROVIDER = '-- เลือกหน่วยงานที่ทวนสอบ --';
  if (!providerName || providerName === PLACEHOLDER_PROVIDER) throw new Error('กรุณาระบุสถาบัน/หน่วยงานที่ทวนสอบ');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) throw new Error('กรุณาระบุวันครบกำหนดในรูปแบบ YYYY-MM-DD');

  const seq = String(allWos.length + 1).padStart(3, '0');
  const woCode = `WO-${dueDate.slice(0, 4)}-${seq}`;
  const now = new Date().toISOString();
  const created = {
    id: `vcc-wo-${Date.now()}`,
    wo_code: woCode,
    cycle_key: planId && plannedMonth ? `${dueDate.slice(0, 4)}:${asset.department}:${targetAssetId}:${plannedMonth}` : null,
    plan_year: planId ? Number(dueDate.slice(0, 4)) : null,
    plan_revision: '00',
    plan_id: planId,
    plan_item_id: planItemId,
    planned_month: plannedMonth,
    asset_id: targetAssetId,
    provider_name: providerName,
    baseline_planned_date: dueDate,
    scheduled_date: dueDate,
    due_date: dueDate,
    original_due_date: dueDate,
    required_due_date: dueDate,
    reschedule_reason: null,
    is_carryover: 0,
    status: 'OPEN',
    result_status: 'PENDING',
    performed_at: null,
    certificate_no: null,
    acceptance_criteria: null,
    result_remarks: null,
    performed_by: null,
    reviewed_by: null,
    reviewed_at: null,
    review_comment: null,
    rejected_reason: null,
    nc_status: null,
    nc_impact_assessment: null,
    hold_released_by: null,
    hold_released_at: null,
    created_at: now,
    created_by: user.id,
    updated_at: now,
    updated_by: user.id
  };
  setLocalWos([...allWos, created]);
  appendLocalAudit('VCC_WO_CREATED', {
    wo_id: created.id,
    wo_code: woCode,
    asset_id: targetAssetId,
    asset_code: asset.asset_code,
    due_date: dueDate,
    original_due_date: dueDate
  });
  return enrichLocalWo(created, allAssets, getDepartmentMap(), allPlans);
};

export const rescheduleVccWorkOrder = async (id, { new_due_date, reason }) => {
  if (isApiMode) {
    const { workOrder } = await apiPost(`/api/vcc/work-orders/${encodeURIComponent(id)}/reschedule`, { new_due_date, reason });
    return workOrder;
  }
  const user = assertLocalVccAccess();
  const isDccUser = Boolean(user.isDcc || user.is_dcc);
  if (!isDccUser) {
    throw new Error('ไม่มีสิทธิ์ปรับเปลี่ยนวันกำหนดการโดยตรง: การเลื่อนกำหนดโดยตรง (Direct Override) สงวนสิทธิ์สำหรับเจ้าหน้าที่ DCC เท่านั้น สำหรับแผนกอื่นโปรดยื่นคำขอเลื่อนกำหนด (Request Reschedule)');
  }
  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];
  if (existing.reschedule_status === 'REQUESTED') {
    throw new Error('ไม่สามารถปรับเปลี่ยนวันกำหนดการโดยตรงได้เนื่องจากมีคำขอเลื่อนกำหนดรอการพิจารณาอยู่ กรุณาพิจารณาอนุมัติหรือไม่อนุมัติคำขอเดิมผ่านกระบวนการพิจารณา');
  }
  const trimmedReason = String(reason || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(new_due_date || '').trim())) {
    throw new Error('กรุณาระบุวันครบกำหนดใหม่ในรูปแบบ YYYY-MM-DD');
  }
  if (!trimmedReason) throw new Error('กรุณาระบุเหตุผลในการขอเลื่อนวันครบกำหนด');
  if (String(new_due_date).trim() === existing.due_date) {
    throw new Error('วันครบกำหนดใหม่ตรงกับวันครบกำหนดปัจจุบัน ไม่มีการเปลี่ยนแปลง');
  }

  const updated = {
    ...existing,
    due_date: String(new_due_date).trim(),
    reschedule_reason: trimmedReason,
    updated_at: new Date().toISOString(),
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);
  appendLocalAudit('VCC_WO_RESCHEDULED', {
    wo_id: id,
    wo_code: existing.wo_code,
    original_due_date: existing.original_due_date,
    before: { due_date: existing.due_date },
    after: { due_date: updated.due_date },
    reason: trimmedReason
  });
  return enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans());
};

export const requestRescheduleVccWorkOrder = async (id, { proposed_due_date, reason }) => {
  if (isApiMode) {
    const { workOrder } = await apiPost(`/api/vcc/work-orders/${encodeURIComponent(id)}/request-reschedule`, { proposed_due_date, reason });
    return workOrder;
  }
  const user = assertLocalVccAccess();
  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];
  if (['CLOSED', 'CANCELLED'].includes(existing.status)) {
    throw new Error('ไม่สามารถขอเลื่อนวันครบกำหนดของใบสั่งงานที่ปิดหรือยกเลิกแล้ว');
  }
  const userLevel = Number(user.approval_level ?? user.approvalLevel ?? user.level ?? 0);
  if (userLevel < 2) {
    throw new Error('ไม่มีสิทธิ์ขอเลื่อนวันครบกำหนด: ผู้ยื่นคำขอต้องมีระดับสิทธิ์ตั้งแต่ L2 (ระดับเจ้าหน้าที่/ผู้ปฏิบัติงาน) ขึ้นไป');
  }
  const isDccUser = Boolean(user.isDcc || user.is_dcc);
  const woDept = String(existing.department || '').toUpperCase().trim();
  const userDepts = [
    user.department,
    user.primary_department,
    user.dept,
    ...(Array.isArray(user.depts) ? user.depts : []),
    ...(Array.isArray(user.departments) ? user.departments : [])
  ]
    .filter(Boolean)
    .map((d) => String(d).toUpperCase().trim());
  const inOwningDept = userDepts.includes(woDept);
  if (!inOwningDept && !isDccUser) {
    throw new Error(`ไม่มีสิทธิ์ขอเลื่อนวันครบกำหนดของใบสั่งงานในแผนก ${woDept}: ผู้ยื่นคำขอต้องสังกัดแผนกเจ้าของเครื่องมือ (สิทธิ์ผู้บริหาร QMR/L6 ไม่สามารถยื่นขอข้ามแผนกได้)`);
  }
  if (existing.reschedule_status === 'REQUESTED') {
    throw new Error('มีคำขอเลื่อนวันครบกำหนดที่รอการพิจารณาอยู่แล้ว ไม่สามารถส่งซ้ำได้');
  }
  const trimmedDate = String(proposed_due_date || '').trim();
  const trimmedReason = String(reason || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
    throw new Error('กรุณาระบุวันครบกำหนดที่เสนอเลื่อนในรูปแบบ YYYY-MM-DD');
  }
  if (!trimmedReason) throw new Error('กรุณาระบุเหตุผลในการขอเลื่อนวันครบกำหนด');
  if (trimmedDate === existing.due_date) {
    throw new Error('วันครบกำหนดใหม่ตรงกับวันครบกำหนดปัจจุบัน ไม่มีการเปลี่ยนแปลง');
  }

  const updated = {
    ...existing,
    reschedule_status: 'REQUESTED',
    proposed_due_date: trimmedDate,
    reschedule_reason: trimmedReason,
    reschedule_requested_by: user.id,
    reschedule_requested_by_name: user.name || user.username,
    reschedule_requested_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);
  appendLocalAudit('VCC_WO_RESCHEDULE_REQUESTED', {
    wo_id: id,
    wo_code: existing.wo_code,
    original_due_date: existing.original_due_date || existing.due_date,
    current_due_date: existing.due_date,
    proposed_due_date: trimmedDate,
    reason: trimmedReason,
    requested_by: user.id
  });
  return enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans());
};

export const approveRescheduleVccWorkOrder = async (id, { comment } = {}) => {
  if (isApiMode) {
    const { workOrder } = await apiPost(`/api/vcc/work-orders/${encodeURIComponent(id)}/approve-reschedule`, { comment });
    return workOrder;
  }
  const user = assertLocalVccAccess();
  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];
  if (existing.reschedule_status !== 'REQUESTED') {
    throw new Error('ไม่มีคำขอเลื่อนวันครบกำหนดที่รอการอนุมัติสำหรับใบสั่งงานนี้');
  }
  if (existing.reschedule_requested_by && (user.id === existing.reschedule_requested_by || user.username === existing.reschedule_requested_by)) {
    throw new Error('การคัดแยกหน้าที่ (Segregation of Duties): ผู้ขอเลื่อนกำหนดวันไม่สามารถอนุมัติการขอเลื่อนของตนเองได้ (ป้องกัน Self-Approval) ต้องให้หัวหน้างานหรือเจ้าหน้าที่อื่นเป็นผู้อนุมัติ');
  }

  const updated = {
    ...existing,
    due_date: existing.proposed_due_date,
    reschedule_status: 'APPROVED',
    reschedule_approved_by: user.id,
    reschedule_approved_by_name: user.name || user.username,
    reschedule_approved_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);
  appendLocalAudit('VCC_WO_RESCHEDULE_APPROVED', {
    wo_id: id,
    wo_code: existing.wo_code,
    original_due_date: existing.original_due_date,
    new_due_date: existing.proposed_due_date,
    approved_by: user.id,
    comment: String(comment || '').trim()
  });
  return enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans());
};

export const rejectRescheduleVccWorkOrder = async (id, { reject_reason } = {}) => {
  if (isApiMode) {
    const { workOrder } = await apiPost(`/api/vcc/work-orders/${encodeURIComponent(id)}/reject-reschedule`, { reject_reason });
    return workOrder;
  }
  const user = assertLocalVccAccess();
  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];
  if (existing.reschedule_status !== 'REQUESTED') {
    throw new Error('ไม่มีคำขอเลื่อนวันครบกำหนดที่รอการอนุมัติสำหรับใบสั่งงานนี้');
  }
  const trimmedReason = String(reject_reason || '').trim();
  if (!trimmedReason) {
    throw new Error('กรุณาระบุเหตุผลในการปฏิเสธการขอเลื่อนวันครบกำหนด');
  }

  const updated = {
    ...existing,
    reschedule_status: 'REJECTED',
    reschedule_rejected_reason: trimmedReason,
    reschedule_approved_by: user.id,
    reschedule_approved_by_name: user.name || user.username,
    reschedule_approved_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);
  appendLocalAudit('VCC_WO_RESCHEDULE_REJECTED', {
    wo_id: id,
    wo_code: existing.wo_code,
    current_due_date: existing.due_date,
    proposed_due_date: existing.proposed_due_date,
    rejected_by: user.id,
    reject_reason: trimmedReason
  });
  return enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans());
};

export const submitVccWorkOrderResult = async (id, payload) => {
  if (isApiMode) {
    const { workOrder } = await apiPost(`/api/vcc/work-orders/${encodeURIComponent(id)}/submit-result`, payload);
    await syncVccTasks().catch(() => {});
    return workOrder;
  }
  const user = assertLocalVccAccess();
  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];

  const performedAt = String(payload.performed_at || '').trim();
  const resultStatus = String(payload.result_status || '').trim().toUpperCase();
  const acceptanceCriteria = String(payload.acceptance_criteria || '').trim();
  const resultRemarks = String(payload.result_remarks || '').trim();

  const isInternal = Boolean(
    existing.provider_type === 'INTERNAL' ||
    existing.calibration_type === 'INTERNAL' ||
    (existing.provider_name && existing.provider_name.includes('ภายใน')) ||
    payload.provider_type === 'INTERNAL' ||
    payload.calibration_type === 'INTERNAL' ||
    existing.asset_code === 'TC001' ||
    existing.asset_id === 'TC001' ||
    existing.asset_id === 'vcc-seed-tc001'
  );

  let certificateNo = String(payload.certificate_no || '').trim();
  if (isInternal && !certificateNo) {
    certificateNo = existing.wo_code;
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(performedAt)) throw new Error('กรุณาระบุวันที่ทวนสอบจริง (YYYY-MM-DD)');
  if (!['PASS', 'FAIL', 'INCONCLUSIVE'].includes(resultStatus)) {
    throw new Error('ผลการทวนสอบต้องเป็น PASS, FAIL หรือ INCONCLUSIVE');
  }
  if (!certificateNo) {
    throw new Error('กรุณาระบุเลขที่ใบรับรอง (Certificate No.) หรืออ้างอิงหลักฐานการทวนสอบก่อนส่งตรวจรับ');
  }
  if (!acceptanceCriteria) {
    throw new Error('กรุณาระบุเกณฑ์ยอมรับ (Acceptance Criteria) ที่ใช้ตรวจเทียบก่อนส่งตรวจรับ');
  }
  if (resultStatus === 'FAIL' && !resultRemarks) {
    throw new Error('กรณีผลไม่ผ่านเกณฑ์ (FAIL) จำเป็นต้องระบุสาเหตุในหมายเหตุ');
  }
  const rawMasterRef = payload.traceability_ref ?? payload.master_reference ?? payload.reference_standard;
  const traceabilityRef = rawMasterRef !== undefined ? String(rawMasterRef || '').trim() : String(existing.traceability_ref || '').trim();
  if (isInternal && !traceabilityRef) {
    throw new Error('กรุณาระบุเครื่องมือมาตรฐานที่ใช้เทียบ (Master Reference) สำหรับงานทวนสอบภายใน');
  }

  const now = new Date().toISOString();
  const nextNcStatus = resultStatus === 'FAIL' || resultStatus === 'INCONCLUSIVE' ? 'OPEN' : 'RELEASED';
  const nextStatus = resultStatus === 'INCONCLUSIVE' ? 'PENDING_REVIEW' : 'CLOSED';
  const updated = {
    ...existing,
    status: nextStatus,
    result_status: resultStatus,
    performed_at: performedAt,
    certificate_no: certificateNo,
    acceptance_criteria: acceptanceCriteria,
    actual_result: payload.actual_result !== undefined ? payload.actual_result : (existing.actual_result || null),
    result_remarks: resultRemarks,
    calibration_provider_name: payload.calibration_provider_name || (isInternal ? 'ทวนสอบภายใน' : existing.calibration_provider_name) || null,
    calibration_method: payload.calibration_method || (isInternal ? 'IN_HOUSE' : (existing.calibration_method || null)),
    traceability_ref: traceabilityRef || null,
    environmental_conditions: payload.environmental_conditions || existing.environmental_conditions || null,
    uncertainty_value: payload.uncertainty_value || existing.uncertainty_value || null,
    calibration_error_value: payload.calibration_error_value || existing.calibration_error_value || null,
    certificate_issue_date: payload.certificate_issue_date || existing.certificate_issue_date || null,
    certificate_valid_until: payload.certificate_valid_until || existing.certificate_valid_until || null,
    cert_file_key: payload.cert_file_key || payload.certificate_file_key || existing.cert_file_key || existing.certificate_file_key || null,
    cert_file_name: payload.cert_file_name || payload.certificate_file_name || existing.cert_file_name || existing.certificate_file_name || null,
    cert_file_size: payload.cert_file_size || payload.certificate_file_size || existing.cert_file_size || existing.certificate_file_size || null,
    cert_sha256_hash: payload.cert_sha256_hash || payload.certificate_file_hash || existing.cert_sha256_hash || existing.certificate_file_hash || null,
    certificate_file_key: payload.cert_file_key || payload.certificate_file_key || existing.certificate_file_key || null,
    certificate_file_name: payload.cert_file_name || payload.certificate_file_name || existing.certificate_file_name || null,
    certificate_file_size: payload.cert_file_size || payload.certificate_file_size || existing.certificate_file_size || null,
    certificate_file_hash: payload.cert_sha256_hash || payload.certificate_file_hash || existing.certificate_file_hash || null,
    performed_by: user.id,
    performed_by_name: user.name,
    recorded_by: user.id,
    recorded_by_name: user.name,
    closed_by: nextStatus === 'CLOSED' ? user.id : null,
    closed_by_name: nextStatus === 'CLOSED' ? user.name : null,
    closed_at: nextStatus === 'CLOSED' ? now : null,
    reviewed_by: null,
    reviewed_by_name: null,
    reviewed_at: null,
    verified_by: null,
    verified_by_name: null,
    verified_at: null,
    nc_status: nextNcStatus,
    rejected_reason: null,
    updated_at: now,
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);

  // Update asset status
  const allAssets = getLocalAssets();
  const aIdx = allAssets.findIndex((a) => a.id === existing.asset_id);
  if (aIdx !== -1) {
    const asset = allAssets[aIdx];
    const nextAssets = [...allAssets];
    if (resultStatus === 'PASS') {
      nextAssets[aIdx] = {
        ...asset,
        status: 'ACTIVE',
        certificate_no: certificateNo,
        certificate_issue_date: payload.certificate_issue_date || asset.certificate_issue_date || null,
        certificate_valid_until: payload.certificate_valid_until || asset.certificate_valid_until || null,
        last_verification_date: performedAt,
        hold_started_at: null,
        updated_at: now,
        updated_by: user.id
      };
    } else {
      nextAssets[aIdx] = {
        ...asset,
        status: 'ON_HOLD',
        hold_started_at: now,
        updated_at: now,
        updated_by: user.id
      };
    }
    setLocalAssets(nextAssets);
  }

  appendLocalAudit('VCC_WO_RESULT_SUBMITTED', {
    wo_id: id,
    wo_code: existing.wo_code,
    result_status: resultStatus,
    certificate_no: certificateNo,
    acceptance_criteria: acceptanceCriteria,
    nc_status: nextNcStatus,
    after: { status: 'CLOSED' }
  });
  await syncVccTasks(user).catch(() => {});
  return enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans());
};

export const approveVccWorkOrder = async (id, comment = '') => {
  if (isApiMode) {
    const { workOrder } = await apiPost(`/api/vcc/work-orders/${encodeURIComponent(id)}/approve`, { comment });
    await syncVccTasks().catch(() => {});
    return workOrder;
  }
  const user = assertLocalVccAccess();
  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];
  if (existing.status !== 'PENDING_REVIEW') {
    throw new Error('อนุมัติปิดงานได้เฉพาะใบสั่งงานที่อยู่ในสถานะรอตรวจรับผล (PENDING_REVIEW) เท่านั้น');
  }
  if (existing.result_status === 'INCONCLUSIVE') {
    throw new Error('ผลรอตรวจซ้ำ (INCONCLUSIVE) ปิดงานไม่ได้ กรุณาส่งกลับเพื่อตรวจซ้ำและบันทึกผลใหม่');
  }

  const settings = getLocalWoSettings();
  const thresholds = getLocalThresholds(settings.approval_doc_type);
  const userLevel = Number(user.approval_level ?? user.approvalLevel ?? 4);

  if (user.id === existing.performed_by) {
    throw new Error('ผู้บันทึกผลไม่สามารถตรวจรับและอนุมัติปิดใบสั่งงานของตนเองได้');
  }
  if (userLevel < thresholds.required_reviewer_level) {
    throw new Error(`ผู้ตรวจรับผลต้องมีระดับอนุมัติ L${thresholds.required_reviewer_level} ขึ้นไปตาม Approval Matrix`);
  }

  const now = new Date().toISOString();
  const updated = {
    ...existing,
    status: 'CLOSED',
    reviewed_by: user.id,
    reviewed_by_name: user.name,
    reviewed_at: now,
    verified_by: user.id,
    verified_by_name: user.name,
    verified_at: now,
    closed_by: user.id,
    closed_by_name: user.name,
    closed_at: now,
    review_comment: String(comment || '').trim(),
    updated_at: now,
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);
  appendLocalAudit('VCC_WO_APPROVED', {
    wo_id: id,
    wo_code: existing.wo_code,
    comment: updated.review_comment
  });
  await syncVccTasks(user).catch(() => {});
  return enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans());
};

export const rejectVccWorkOrder = async (id, reason = '') => {
  if (isApiMode) {
    const { workOrder } = await apiPost(`/api/vcc/work-orders/${encodeURIComponent(id)}/reject`, { reason });
    await syncVccTasks().catch(() => {});
    return workOrder;
  }
  const user = assertLocalVccAccess();
  const trimmedReason = String(reason || '').trim();
  if (!trimmedReason) throw new Error('กรุณาระบุเหตุผลในการส่งกลับแก้ไขผลทวนสอบ');

  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];

  const settings = getLocalWoSettings();
  const thresholds = getLocalThresholds(settings.approval_doc_type);
  const userLevel = Number(user.approval_level ?? user.approvalLevel ?? 4);
  if (user.id === existing.performed_by) {
    throw new Error('ผู้บันทึกผลไม่สามารถพิจารณาใบสั่งงานของตนเองได้');
  }
  if (userLevel < thresholds.required_reviewer_level) {
    throw new Error(`ผู้ตรวจรับผลต้องมีระดับอนุมัติ L${thresholds.required_reviewer_level} ขึ้นไปตาม Approval Matrix`);
  }

  const updated = {
    ...existing,
    status: 'REJECTED',
    rejected_reason: trimmedReason,
    updated_at: new Date().toISOString(),
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);
  appendLocalAudit('VCC_WO_REJECTED', { wo_id: id, wo_code: existing.wo_code, reason: trimmedReason });
  await syncVccTasks(user).catch(() => {});
  return enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans());
};

export const releaseVccWorkOrderHold = async (id, impact_assessment = '', release_reason = '') => {
  if (isApiMode) {
    const { workOrder } = await apiPost(`/api/vcc/work-orders/${encodeURIComponent(id)}/release-hold`, { impact_assessment, release_reason });
    return workOrder;
  }
  const user = assertLocalVccAccess();
  const trimmedImpact = String(impact_assessment || '').trim();
  const trimmedReason = String(release_reason || '').trim();
  if (!trimmedReason) {
    throw new Error('กรุณาระบุเหตุผลการปลดระงับและการแก้ไขที่ทำแล้ว ก่อนปลดระงับเครื่องมือ');
  }
  if (!trimmedImpact) {
    throw new Error('กรุณาระบุผลการประเมินผลกระทบและการแก้ไข (NC Impact Assessment) ก่อนปลดระงับเครื่องมือ');
  }

  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];
  if (existing.nc_status !== 'OPEN') {
    throw new Error('รายการนี้ไม่ได้อยู่ในสถานะระงับใช้งาน (ON_HOLD)');
  }

  const settings = getLocalWoSettings();
  const thresholds = getLocalThresholds(settings.approval_doc_type);
  const userLevel = Number(user.approval_level ?? user.approvalLevel ?? 4);
  if (userLevel < thresholds.required_approver_level) {
    throw new Error(`ผู้สั่งปลดระงับเครื่องมือ (ON_HOLD) ต้องมีระดับอนุมัติ L${thresholds.required_approver_level} ขึ้นไปตาม Approval Matrix`);
  }
  if (user.id === existing.performed_by) {
    throw new Error('ผู้บันทึกผลไม่สามารถปลดระงับเครื่องมือจากผลที่ตนบันทึกได้ (ต้องให้ผู้อื่นดำเนินการ)');
  }
  if (existing.status !== 'CLOSED') {
    throw new Error('ต้องตรวจรับผลและปิดใบสั่งงานก่อน จึงจะปลดระงับเครื่องมือได้');
  }

  const now = new Date().toISOString();
  const updated = {
    ...existing,
    nc_status: 'RELEASED',
    nc_impact_assessment: trimmedImpact,
    hold_released_by: user.id,
    hold_released_by_name: user.name,
    hold_released_at: now,
    updated_at: now,
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);
  appendLocalAudit('VCC_WO_HOLD_RELEASED', {
    wo_id: id,
    wo_code: existing.wo_code,
    release_reason: trimmedReason,
    impact_assessment: trimmedImpact
  });
  return enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans());
};

export const cancelVccWorkOrder = async (id, { cancellation_category, cancellation_reason } = {}) => {
  if (isApiMode) {
    const { workOrder } = await apiPost(`/api/vcc/work-orders/${encodeURIComponent(id)}/cancel`, { cancellation_category, cancellation_reason });
    await syncVccTasks().catch(() => {});
    return workOrder;
  }
  const user = assertLocalVccAccess();
  const reason = String(cancellation_reason || '').trim();
  if (!['MISTAKE_CREATION', 'AUTHORIZED_CANCEL'].includes(cancellation_category)) {
    throw new Error('ประเภทการยกเลิกต้องเป็น MISTAKE_CREATION หรือ AUTHORIZED_CANCEL');
  }
  if (!reason) throw new Error('กรุณาระบุเหตุผลในการขอยกเลิกใบสั่งงาน');
  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];
  if (['CLOSED', 'CANCELLED'].includes(existing.status)) throw new Error('ยกเลิกได้เฉพาะใบสั่งงานที่ยังไม่ปิดหรือยกเลิก');
  const department = existing.department || getLocalAssets().find((a) => a.id === existing.asset_id)?.department;
  if (!canManageVccAsset(user, department)) {
    throw new Error('ยกเลิกใบสั่งงานได้เฉพาะหัวหน้าแผนกเจ้าของงาน (L4 ขึ้นไป) หรือ DCC เท่านั้น');
  }
  if (existing.nc_status === 'OPEN') {
    throw new Error('ใบสั่งงานนี้มีผลไม่ผ่าน/รอตรวจซ้ำและเครื่องมือถูกระงับใช้อยู่ ต้องตรวจรับผลและปลดระงับตามขั้นตอนก่อน ยกเลิกไม่ได้');
  }
  const now = new Date().toISOString();
  const updated = {
    ...existing,
    status: 'CANCELLED',
    cancellation_category,
    cancellation_reason: reason,
    cancelled_by: user.id,
    cancelled_at: now,
    updated_at: now,
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);
  appendLocalAudit('VCC_WO_CANCELLED', { wo_id: id, wo_code: existing.wo_code, cancellation_category, cancellation_reason: reason });
  await syncVccTasks(user).catch(() => {});
  return enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans());
};

export const uploadVccWorkOrderCertificate = async (id, file, { filename, certificate_no, issue_date, valid_until, change_reason, amendment } = {}) => {
  if (isApiMode) {
    const params = new URLSearchParams();
    if (filename) params.append('filename', filename);
    if (certificate_no) params.append('certificate_no', certificate_no);
    if (issue_date) params.append('issue_date', issue_date);
    if (valid_until) params.append('valid_until', valid_until);
    if (change_reason) params.append('change_reason', change_reason);
    if (amendment) params.append('amendment', '1');
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await apiUpload(`/api/vcc/work-orders/${encodeURIComponent(id)}/certificate-file${qs}`, file);
    return res;
  }
  const user = assertLocalVccAccess();
  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];

  const fileKey = `vcc_cert_${id}_v${(existing.certificate_version || 0) + 1}`;
  let savedFile = null;
  try {
    savedFile = await saveVccPdfFile(fileKey, file);
  } catch {
    savedFile = {
      fileKey,
      fileName: filename || file?.name || 'certificate.pdf',
      fileSize: file?.size || 0,
      sha256: 'mock-sha256-hash-' + Date.now()
    };
  }

  const now = new Date().toISOString();
  const updated = {
    ...existing,
    cert_file_key: savedFile.fileKey,
    cert_file_name: savedFile.fileName,
    cert_file_size: savedFile.fileSize,
    cert_sha256_hash: savedFile.sha256,
    certificate_file_key: savedFile.fileKey,
    certificate_file_name: savedFile.fileName,
    certificate_file_size: savedFile.fileSize,
    certificate_file_hash: savedFile.sha256,
    certificate_version: (existing.certificate_version || 0) + 1,
    certificate_uploaded_at: now,
    certificate_uploaded_by: user.id,
    certificate_uploaded_by_name: user.name,
    updated_at: now,
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);
  return { workOrder: enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans()), certificate_version: updated.certificate_version };
};

export const downloadVccWorkOrderCertificate = async (id, options = {}) => {
  const opts = typeof options === 'string'
    ? { filename: options, purpose: 'download' }
    : { purpose: 'view', ...options };
  const { version, purpose = 'view', filename } = opts;
  if (isApiMode) {
    const params = new URLSearchParams();
    if (version) params.append('version', version);
    if (purpose) params.append('purpose', purpose);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const blob = await apiBlob(`/api/vcc/work-orders/${encodeURIComponent(id)}/certificate-file${qs}`, { purpose });
    return blob;
  }
  const allWos = getLocalWos();
  const wo = allWos.find((w) => w.id === id);
  const fileKey = wo?.cert_file_key || wo?.certificate_file_key || wo?.certificate_file_name || `vcc_cert_${id}`;
  const blob = await getVccPdfBlob(fileKey, wo);

  if (purpose === 'download' && typeof document !== 'undefined') {
    const downloadBlob = blob || new Blob(['%PDF-1.4 Mock Calibration Certificate'], { type: 'application/pdf' });
    const url = URL.createObjectURL(downloadBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || wo?.cert_file_name || wo?.certificate_file_name || `certificate_${wo?.wo_code || id}.pdf`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }, 2000);
    return downloadBlob;
  }
  return blob || new Blob(['%PDF-1.4 Mock Calibration Certificate'], { type: 'application/pdf' });
};

export const fetchVccWorkOrderCertificates = async (id) => {
  if (isApiMode) {
    const { certificates } = await apiGet(`/api/vcc/work-orders/${encodeURIComponent(id)}/certificates`);
    return certificates || [];
  }
  return [];
};

export const requestVccWorkOrderAmendment = async (id, payload) => {
  if (isApiMode) {
    const res = await apiPost(`/api/vcc/work-orders/${encodeURIComponent(id)}/amendment-requests`, payload);
    return res;
  }
  const user = assertLocalVccAccess();
  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];
  if (existing.status !== 'CLOSED') {
    throw new Error('การแก้ไข (Amendment) ทำได้เฉพาะใบสั่งงานที่ปิดงาน (CLOSED) สำเร็จแล้วเท่านั้น');
  }
  const reason = String(payload.amendment_reason || payload.reason || '').trim();
  if (!reason) {
    throw new Error('กรุณาระบุเหตุผลและความจำเป็นในการแก้ไขผลใบสั่งงานที่ปิดไปแล้ว (Amendment Reason)');
  }
  const reqId = `AMEND-REQ-${Date.now()}`;
  const newReq = {
    id: reqId,
    work_order_id: id,
    requested_by: user.id,
    requested_by_name: user.name,
    requested_at: new Date().toISOString(),
    amendment_reason: reason,
    proposed_changes: payload,
    status: 'PENDING'
  };
  return { request: newReq, message: 'บันทึกคำขอแก้ไข (Amendment Request) เรียบร้อยแล้ว รอการอนุมัติ' };
};

export const approveVccWorkOrderAmendment = async (id, requestId, payload = {}) => {
  if (isApiMode) {
    const url = requestId
      ? `/api/vcc/work-orders/${encodeURIComponent(id)}/amendment-requests/${encodeURIComponent(requestId)}/approve`
      : `/api/vcc/work-orders/${encodeURIComponent(id)}/approve-amendment`;
    const res = await apiPost(url, payload);
    return res;
  }
  const user = assertLocalVccAccess();
  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];
  if (user.id === existing.performed_by) {
    throw new Error('การคัดแยกหน้าที่ (Segregation of Duties): ผู้บันทึกผลการสอบเทียบไม่สามารถอนุมัติการแก้ไข (Amendment) ของตนเองได้ แม้จะมีสิทธิ์ระดับ L5+ ขึ้นไป (ต้องให้ผู้อนุมัติอื่นเป็นผู้ดำเนินการ)');
  }
  if (payload.requested_by && (user.id === payload.requested_by || user.username === payload.requested_by)) {
    throw new Error('การคัดแยกหน้าที่ (Segregation of Duties): ผู้ร้องขอแก้ไขผลไม่สามารถอนุมัติการแก้ไข (Amendment) ของตนเองได้ (ต้องให้ผู้อนุมัติแยกคนเป็นผู้ดำเนินการ)');
  }
  const now = new Date().toISOString();
  const nextNcStatus = payload.result_status === 'FAIL' ? 'OPEN' : existing.nc_status;
  const updated = {
    ...existing,
    ...payload,
    nc_status: nextNcStatus,
    is_amended: 1,
    amended_at: now,
    amended_by: user.id,
    amended_by_name: user.name,
    amendment_reason: payload.amendment_reason || payload.reason || '',
    updated_at: now,
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);
  return enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans());
};

export const rejectVccWorkOrderAmendment = async (id, requestId, payload = {}) => {
  if (isApiMode) {
    const url = requestId
      ? `/api/vcc/work-orders/${encodeURIComponent(id)}/amendment-requests/${encodeURIComponent(requestId)}/reject`
      : `/api/vcc/work-orders/${encodeURIComponent(id)}/reject-amendment`;
    return await apiPost(url, payload);
  }
  return { message: 'ปฏิเสธคำขอแก้ไขเรียบร้อยแล้ว', status: 'REJECTED' };
};

export const fetchVccWorkOrderAmendmentRequests = async (id) => {
  if (isApiMode) {
    const { requests } = await apiGet(`/api/vcc/work-orders/${encodeURIComponent(id)}/amendment-requests`);
    return requests || [];
  }
  return [];
};

export const amendVccWorkOrder = async (id, payload) => {
  if (isApiMode) {
    const res = await apiPost(`/api/vcc/work-orders/${encodeURIComponent(id)}/amend`, payload);
    return res.workOrder || res;
  }
  const user = assertLocalVccAccess();
  const allWos = getLocalWos();
  const idx = allWos.findIndex((w) => w.id === id);
  if (idx === -1) throw new Error('ไม่พบใบสั่งงานทวนสอบ/สอบเทียบ');
  const existing = allWos[idx];
  if (existing.status !== 'CLOSED') {
    throw new Error('การแก้ไข (Amendment) ทำได้เฉพาะใบสั่งงานที่ปิดงาน (CLOSED) สำเร็จแล้วเท่านั้น');
  }
  if (user.id === existing.performed_by) {
    throw new Error('ผู้บันทึกผลการสอบเทียบไม่สามารถแก้ไขผลของตนเองโดยตรงได้');
  }
  const now = new Date().toISOString();
  const updated = {
    ...existing,
    ...payload,
    is_amended: 1,
    amended_at: now,
    amended_by: user.id,
    amended_by_name: user.name,
    amendment_reason: payload.amendment_reason || payload.reason || '',
    updated_at: now,
    updated_by: user.id
  };
  const next = [...allWos];
  next[idx] = updated;
  setLocalWos(next);
  appendLocalAudit('VCC_WO_RESULT_AMENDED', {
    wo_id: id,
    wo_code: existing.wo_code,
    reason: updated.amendment_reason,
    before: existing,
    after: updated
  });
  return enrichLocalWo(updated, getLocalAssets(), getDepartmentMap(), getLocalPlans());
};

export const fetchVccWorkOrderAmendments = async (id) => {
  if (isApiMode) {
    const { amendments } = await apiGet(`/api/vcc/work-orders/${encodeURIComponent(id)}/amendments`);
    return amendments || [];
  }
  return [];
};

