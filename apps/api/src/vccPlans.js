import { canManageModule, canCreateVccDepartment } from './moduleAccess.js';
import { loadVccProfiles, controlledVccForm, configurationIncomplete, vccProfileThresholds, vccProfileReadiness } from './vccConfiguration.js';
// VCC (Verify and Calibration Center) — Phase 2: Calibration Schedule Rules, Annual Plan Matrix & Plan Approval API.
import { getThresholds } from './approval.js';
import { requireVccAccess, requireDccOnly, getUserDepartments, canReadVccDepartment, vccDeptScopeSql, VCC_DEPT_FORBIDDEN } from './vccAuth.js';
import { generateWorkOrdersForApprovedPlan, buildWorkOrderReconciliationStatements } from './vccWorkOrders.js';
import { fetchNotificationTasks } from './vccNotifications.js';
import { embedThaiFonts, sanitizePdfText } from './utils/pdfThaiFont.js';

const DCC_ONLY = { error: 'เฉพาะ DCC เท่านั้นที่ใช้งานส่วนนี้ได้' };
const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
export const PLAN_STATUSES = ['DRAFT', 'PENDING_REVIEW', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED'];
export const DUE_DATE_RULES = ['END_OF_MONTH', 'START_OF_MONTH'];

const DEFAULT_PROVIDERS = ['ห้องปฏิบัติการภายนอก', 'ทวนสอบภายใน', 'บ.ยูโรแพค จำกัด'];
const DEFAULT_PLAN_SETTINGS = {
  default_doc_code: 'VCC-PLAN',
  approval_doc_type: 'FM',
  due_date_rule: 'END_OF_MONTH'
};

const clean = (v, max) => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null);
const cleanOpt = (v, max) => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length <= max ? trimmed : null;
};
const isUnique = (err) => /UNIQUE/.test(String(err?.message));

export const computeDueDateForMonth = (year, month, rule = 'END_OF_MONTH') => {
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return null;
  const mm = String(m).padStart(2, '0');
  if (rule === 'START_OF_MONTH') {
    return `${y}-${mm}-01`;
  }
  // Last day of month in UTC/Gregorian calendar (handles leap years accurately)
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${mm}-${String(lastDay).padStart(2, '0')}`;
};

export const computeDueDates = (year, plannedMonths, rule = 'END_OF_MONTH') =>
  (plannedMonths || [])
    .map((m) => computeDueDateForMonth(year, m, rule))
    .filter(Boolean);

const parsePlannedMonths = (raw) => {
  if (!Array.isArray(raw)) return null;
  const nums = raw.map((m) => Number(m));
  if (nums.some((m) => !Number.isInteger(m) || m < 1 || m > 12)) return null;
  return nums.sort((a, b) => a - b);
};

const loadProviders = async (db) => {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'vcc_calibration_providers'").first();
  if (!row) return DEFAULT_PROVIDERS;
  try {
    return JSON.parse(row.value);
  } catch {
    return DEFAULT_PROVIDERS;
  }
};

const loadPlanSettings = async (db) => {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'vcc_plan_settings'").first();
  if (!row) return { ...DEFAULT_PLAN_SETTINGS };
  try {
    return { ...DEFAULT_PLAN_SETTINGS, ...JSON.parse(row.value) };
  } catch {
    return { ...DEFAULT_PLAN_SETTINGS };
  }
};

export const loadDocumentProfiles = loadVccProfiles;

export const getDocumentProfileForDept = async (db, dept) => {
  const profiles = await loadDocumentProfiles(db);
  const normalizedDept = String(dept || '').toUpperCase().trim();
  const profile = profiles[normalizedDept];
  if (!profile) return null; // STRICT: NO FALLBACK ACROSS DEPARTMENTS
  return profile;
};

const planPolicy = async (db, plan) => {
  let snapshot = {};
  try { snapshot = JSON.parse(plan.profile_snapshot || '{}'); } catch {}
  return snapshot.reviewer_dept ? snapshot : await getDocumentProfileForDept(db, plan.department);
};

const getPlanDecisionCheck = async (db) => {
  const profiles = await loadVccProfiles(db);
  const policy = await vccProfileThresholds(db);
  return (user, plan, review) => {
    if (!user || user.status && user.status !== 'ACTIVE') return 'บัญชีผู้รับผิดชอบไม่พร้อมใช้งาน';
    if (user.id === plan.prepared_by) return review ? 'ผู้จัดทำไม่สามารถเป็นผู้ทบทวนแผนของตนเองได้ (Segregation of Duties)' : 'ผู้จัดทำไม่สามารถเป็นผู้อนุมัติแผนของตนเองได้ (Segregation of Duties)';
    if (!review && user.id === plan.reviewed_by) return 'ผู้ทบทวนไม่สามารถอนุมัติแผนที่ตนทบทวนได้ (Segregation of Duties)';
    let snapshot = {};
    try { snapshot = JSON.parse(plan.profile_snapshot || '{}'); } catch {}
    const profile = snapshot.reviewer_dept ? snapshot : profiles[plan.department];
    const stage = review ? 'reviewer' : 'approver';
    const required = Math.max(policy[`required_${stage}_level`], Number(profile?.[`required_${stage}_level`] || 0));
    const assigned = plan[`assigned_${stage}_id`];
    if (assigned && assigned !== user.id) return `เฉพาะ${review ? 'ผู้ทบทวน' : 'ผู้อนุมัติ'}ที่ได้รับมอบหมายตามแบบฟอร์มเอกสารควบคุมเท่านั้น`;
    if (Number(user.approval_level) < required) return `ต้องมีระดับ L${required} ขึ้นไป`;
    const stageDept = profile?.[`${stage}_dept`];
    if (assigned && stageDept) {
      if (!userBelongsToDept(user, stageDept) && !userBelongsToDept(user, plan.department)) {
        return 'ผู้รับผิดชอบต้องสังกัดแผนกตามค่าตั้งค่างานนี้';
      }
    } else if (!userBelongsToDept(user, plan.department)) return 'ไม่มีสิทธิ์ดำเนินการในแผนกนี้';
    return null;
  };
};
const planActions = (decide, user, plan) => [
  ...(plan.status === 'PENDING_REVIEW' && !decide(user,plan,true) ? ['REVIEW','REJECT'] : []),
  ...(plan.status === 'PENDING_APPROVAL' && !decide(user,plan,false) ? ['APPROVE','REJECT'] : [])
];

export const generatePlanPdfBuffer = async (plan, items = [], signatories = {}) => {
  const { PDFDocument, rgb } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  const { font, fontBold } = await embedThaiFonts(doc);

  const safeText = (text, fallback = '-') => sanitizePdfText(text, fallback, font);
  const safeBoldText = (text, fallback = '-') => sanitizePdfText(text, fallback, fontBold);

  const planYear = safeText(plan.plan_year, String(new Date().getFullYear()));
  const dept = safeText(plan.department, 'GEN');
  const defaultDocCode = `VCC-AP-${dept}-${planYear}`;
  const docCode = safeText(plan.document_code || defaultDocCode, defaultDocCode);
  const rev = safeText(plan.revision, '01');
  const issueDate = safeText(plan.form_issue_date, '-');
  const effectiveDate = safeText(plan.effective_date, '-');
  const attemptId = safeText(plan.approval_attempt_id, 'N/A');

  const rawTitle = safeBoldText(plan.title, '');
  const title = rawTitle.length > 3 ? rawTitle : `ANNUAL VERIFICATION & CALIBRATION PLAN ${planYear} (${dept})`;

  const prepName = safeText(signatories.preparer?.name || plan.prepared_by_name || plan.prepared_by, 'Preparer');
  const prepPos = safeText(signatories.preparer?.position || plan.prepared_by_position, 'Quality Staff');
  const prepDate = safeText(plan.prepared_at, '-');

  const revName = safeText(signatories.reviewer?.name || plan.reviewed_by_name || plan.reviewed_by, 'Reviewer');
  const revPos = safeText(signatories.reviewer?.position || plan.reviewed_by_position, 'Department Reviewer');
  const revDate = safeText(plan.reviewed_at, '-');

  const appName = safeText(signatories.approver?.name || plan.approved_by_name || plan.approved_by, 'Approver');
  const appPos = safeText(signatories.approver?.position || plan.approved_by_position, 'Management Approver');
  const appDate = safeText(plan.approved_at, new Date().toISOString().slice(0, 10));

  // Pagination calculation (Landscape A4: 841.89 x 595.28)
  const itemsPerPage = 14;
  const totalPages = Math.max(1, Math.ceil((items.length || 1) / itemsPerPage));

  for (let pIdx = 0; pIdx < totalPages; pIdx++) {
    const page = doc.addPage([841.89, 595.28]);
    const isLastPage = pIdx === totalPages - 1;

    // Header Top Banner (Dark Navy)
    page.drawRectangle({
      x: 36,
      y: 520,
      width: 769.89,
      height: 52,
      color: rgb(0.08, 0.15, 0.3)
    });

    page.drawText(safeBoldText('QMS PORTAL · VERIFY & CALIBRATION CENTER (VCC)', 'QMS PORTAL - VCC'), {
      x: 48,
      y: 554,
      size: 9,
      font: fontBold,
      color: rgb(0.75, 0.85, 1)
    });

    page.drawText(title.toUpperCase().slice(0, 70), {
      x: 48,
      y: 532,
      size: 13,
      font: fontBold,
      color: rgb(1, 1, 1)
    });

    page.drawText('CONTROLLED RECORD', {
      x: 580,
      y: 554,
      size: 8.5,
      font: fontBold,
      color: rgb(0.65, 0.9, 0.75)
    });

    page.drawText('STATUS: APPROVED (ELECTRONIC SIGNATURE)', {
      x: 580,
      y: 532,
      size: 9.5,
      font: fontBold,
      color: rgb(0.5, 1, 0.6)
    });

    // Metadata Sub-banner
    page.drawRectangle({
      x: 36,
      y: 472,
      width: 769.89,
      height: 42,
      color: rgb(0.96, 0.97, 0.99),
      borderColor: rgb(0.85, 0.88, 0.92),
      borderWidth: 1
    });

    page.drawText(`Document Ref / ID: ${docCode} Rev.${rev}`, {
      x: 48,
      y: 498,
      size: 8.5,
      font: fontBold,
      color: rgb(0.15, 0.2, 0.3)
    });

    page.drawText(`Department: ${dept}    |    Plan Year: ${planYear}`, {
      x: 48,
      y: 482,
      size: 8,
      font,
      color: rgb(0.3, 0.35, 0.4)
    });

    page.drawText(`Effective Date: ${effectiveDate}    |    Form Issue Date: ${issueDate}`, {
      x: 360,
      y: 498,
      size: 8,
      font,
      color: rgb(0.3, 0.35, 0.4)
    });

    page.drawText(`Attempt Hash / ID: ${attemptId}`, {
      x: 360,
      y: 482,
      size: 8,
      font,
      color: rgb(0.35, 0.4, 0.45)
    });

    page.drawText(`Page ${pIdx + 1} of ${totalPages}`, {
      x: 730,
      y: 490,
      size: 8.5,
      font: fontBold,
      color: rgb(0.2, 0.25, 0.35)
    });

    // Table Header Box (Dark Slate)
    let y = 450;
    page.drawRectangle({
      x: 36,
      y: y - 16,
      width: 769.89,
      height: 18,
      color: rgb(0.18, 0.24, 0.32)
    });

    page.drawText('No.', { x: 42, y: y - 11, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
    page.drawText('Asset Code', { x: 64, y: y - 11, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
    page.drawText('Equipment Name', { x: 140, y: y - 11, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
    page.drawText('Brand / Model', { x: 265, y: y - 11, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
    page.drawText('MPE / Criteria', { x: 375, y: y - 11, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
    page.drawText('Cal. Points', { x: 475, y: y - 11, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
    page.drawText('Schedule', { x: 550, y: y - 11, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
    page.drawText('Provider', { x: 625, y: y - 11, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
    page.drawText('Responsible', { x: 715, y: y - 11, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });

    y -= 20;

    const pageItems = items.slice(pIdx * itemsPerPage, (pIdx + 1) * itemsPerPage);

    if (pageItems.length === 0) {
      page.drawText('No measuring equipment scheduled in this annual plan.', {
        x: 48,
        y: y - 10,
        size: 8,
        font,
        color: rgb(0.5, 0.5, 0.5)
      });
    }

    pageItems.forEach((item, idx) => {
      const globalIdx = pIdx * itemsPerPage + idx + 1;
      const noStr = String(globalIdx).padStart(2, '0');
      const assetCode = safeBoldText(item.asset_code, '-').slice(0, 14);
      const assetName = safeText(item.asset_name || item.asset_code, 'Instrument').slice(0, 23);
      const brandModel = safeText(`${item.brand || ''} ${item.model || item.serial_no || ''}`.trim(), '-').slice(0, 19);
      const mpeCriteria = safeText(item.mpe || item.acceptance_criteria, '-').slice(0, 18);
      const points = safeText(item.calibration_points, '-').slice(0, 13);
      const months = safeBoldText(Array.isArray(item.planned_months) && item.planned_months.length > 0 ? item.planned_months.join(',') : '-', '-');
      const provider = safeText(item.provider_name, 'In-house').slice(0, 14);
      const responsible = safeText(item.responsible_person || item.responsible_label, 'Supervisor').slice(0, 15);

      // Alternating row background
      if (idx % 2 === 1) {
        page.drawRectangle({
          x: 36,
          y: y - 14,
          width: 769.89,
          height: 16,
          color: rgb(0.97, 0.98, 0.99)
        });
      }

      page.drawText(noStr, { x: 42, y: y - 10, size: 7.5, font, color: rgb(0.2, 0.2, 0.2) });
      page.drawText(assetCode, { x: 64, y: y - 10, size: 7.5, font: fontBold, color: rgb(0.1, 0.2, 0.4) });
      page.drawText(assetName, { x: 140, y: y - 10, size: 7.5, font, color: rgb(0.2, 0.2, 0.2) });
      page.drawText(brandModel, { x: 265, y: y - 10, size: 7.5, font, color: rgb(0.3, 0.3, 0.3) });
      page.drawText(mpeCriteria, { x: 375, y: y - 10, size: 7.5, font, color: rgb(0.2, 0.2, 0.2) });
      page.drawText(points, { x: 475, y: y - 10, size: 7.5, font, color: rgb(0.3, 0.3, 0.3) });
      page.drawText(months, { x: 550, y: y - 10, size: 7.5, font: fontBold, color: rgb(0.1, 0.4, 0.2) });
      page.drawText(provider, { x: 625, y: y - 10, size: 7.5, font, color: rgb(0.3, 0.3, 0.3) });
      page.drawText(responsible, { x: 715, y: y - 10, size: 7.5, font, color: rgb(0.2, 0.2, 0.2) });

      // Horizontal separator line
      page.drawLine({
        start: { x: 36, y: y - 14 },
        end: { x: 805.89, y: y - 14 },
        thickness: 0.5,
        color: rgb(0.88, 0.9, 0.92)
      });

      y -= 16;
    });

    // On the last page, render the Electronic Signature Certification Block
    if (isLastPage) {
      const boxY = 60;
      const boxW = 250;
      const boxH = 68;

      // 1. Prepared By Box
      page.drawRectangle({
        x: 36,
        y: boxY,
        width: boxW,
        height: boxH,
        color: rgb(0.98, 0.99, 1),
        borderColor: rgb(0.8, 0.85, 0.92),
        borderWidth: 1
      });
      page.drawText('PREPARED BY (Electronic Signature)', { x: 44, y: boxY + 54, size: 7.5, font: fontBold, color: rgb(0.2, 0.3, 0.5) });
      page.drawText(`Name: ${prepName}`, { x: 44, y: boxY + 40, size: 8, font, color: rgb(0.15, 0.15, 0.15) });
      page.drawText(`Position: ${prepPos}`, { x: 44, y: boxY + 28, size: 7.5, font, color: rgb(0.35, 0.35, 0.35) });
      page.drawText(`Date/Time: ${prepDate}`, { x: 44, y: boxY + 16, size: 7, font, color: rgb(0.4, 0.4, 0.4) });
      page.drawText('State: SUBMITTED ELECTRONICALLY', { x: 44, y: boxY + 5, size: 6.5, font: fontBold, color: rgb(0.1, 0.5, 0.3) });

      // 2. Reviewed By Box
      page.drawRectangle({
        x: 296,
        y: boxY,
        width: boxW,
        height: boxH,
        color: rgb(0.98, 0.99, 1),
        borderColor: rgb(0.8, 0.85, 0.92),
        borderWidth: 1
      });
      page.drawText('REVIEWED BY (Electronic Signature)', { x: 304, y: boxY + 54, size: 7.5, font: fontBold, color: rgb(0.2, 0.3, 0.5) });
      page.drawText(`Name: ${revName}`, { x: 304, y: boxY + 40, size: 8, font, color: rgb(0.15, 0.15, 0.15) });
      page.drawText(`Position: ${revPos}`, { x: 304, y: boxY + 28, size: 7.5, font, color: rgb(0.35, 0.35, 0.35) });
      page.drawText(`Date/Time: ${revDate}`, { x: 304, y: boxY + 16, size: 7, font, color: rgb(0.4, 0.4, 0.4) });
      page.drawText('State: REVIEWED & VERIFIED', { x: 304, y: boxY + 5, size: 6.5, font: fontBold, color: rgb(0.1, 0.4, 0.6) });

      // 3. Approved By Box
      page.drawRectangle({
        x: 556,
        y: boxY,
        width: 249.89,
        height: boxH,
        color: rgb(0.96, 0.99, 0.97),
        borderColor: rgb(0.7, 0.85, 0.75),
        borderWidth: 1
      });
      page.drawText('APPROVED BY (Electronic Signature)', { x: 564, y: boxY + 54, size: 7.5, font: fontBold, color: rgb(0.1, 0.45, 0.25) });
      page.drawText(`Name: ${appName}`, { x: 564, y: boxY + 40, size: 8, font, color: rgb(0.15, 0.15, 0.15) });
      page.drawText(`Position: ${appPos}`, { x: 564, y: boxY + 28, size: 7.5, font, color: rgb(0.35, 0.35, 0.35) });
      page.drawText(`Date/Time: ${appDate}`, { x: 564, y: boxY + 16, size: 7, font, color: rgb(0.4, 0.4, 0.4) });
      page.drawText('State: APPROVED & AUTHORIZED', { x: 564, y: boxY + 5, size: 6.5, font: fontBold, color: rgb(0.08, 0.5, 0.2) });
    }

    // Official Footer (WORM storage statement)
    page.drawText('CONTROLLED ELECTRONIC DOCUMENT - QMS PORTAL VCC', {
      x: 36,
      y: 28,
      size: 7.5,
      font: fontBold,
      color: rgb(0.35, 0.4, 0.45)
    });

    page.drawText('Cryptographically validated on Cloudflare R2 & D1 ledger. Uncontrolled when printed or detached from QMS-Portal.', {
      x: 36,
      y: 16,
      size: 7,
      font,
      color: rgb(0.5, 0.55, 0.6)
    });
  }

  return await doc.save();
};

export { getUserDepartments };

export const userBelongsToDept = (user, planDepartment) => {
  if (!user) return false;
  const isDccUser = Boolean(user.isDcc || Number(user.is_dcc) === 1 || user.role === 'DCC_ADMIN');
  const isQmrUser = Boolean(user.isQmr || Number(user.is_qmr) === 1 || user.role === 'QMR');
  const level = Number(user.approval_level ?? user.approvalLevel ?? user.level ?? 0);
  if (isDccUser || isQmrUser || level >= 6) return true;
  const normTarget = String(planDepartment || '').toUpperCase().trim();
  if (!normTarget) return false;
  const depts = getUserDepartments(user);
  return depts.includes(normTarget);
};

export const isUserAuthorizedForPlanDept = userBelongsToDept;

const PLAN_SELECT = `
  SELECT p.*,
    p_parent.revision AS parent_revision,
    d.name_th AS department_name_th,
    u_prep.name AS prepared_by_name,
    u_prep.position AS prepared_by_position,
    u_rev.name AS reviewed_by_name,
    u_rev.position AS reviewed_by_position,
    u_app.name AS approved_by_name,
    u_app.position AS approved_by_position,
    u_rej.name AS rejected_by_name,
    u_ass_rev.name AS assigned_reviewer_name,
    u_ass_rev.position AS assigned_reviewer_position,
    u_ass_app.name AS assigned_approver_name,
    u_ass_app.position AS assigned_approver_position,
    (SELECT COUNT(*) FROM vcc_annual_plan_items i WHERE i.plan_id = p.id) AS item_count,
    (SELECT COUNT(*) FROM vcc_annual_plan_items i JOIN vcc_assets a ON a.id = i.asset_id WHERE i.plan_id = p.id AND a.is_group = 1) AS group_item_count
  FROM vcc_annual_plans p
  LEFT JOIN vcc_annual_plans p_parent ON p_parent.id = p.parent_plan_id
  LEFT JOIN departments d ON d.code = p.department
  LEFT JOIN users u_prep ON u_prep.id = p.prepared_by
  LEFT JOIN users u_rev ON u_rev.id = p.reviewed_by
  LEFT JOIN users u_app ON u_app.id = p.approved_by
  LEFT JOIN users u_rej ON u_rej.id = p.rejected_by
  LEFT JOIN users u_ass_rev ON u_ass_rev.id = p.assigned_reviewer_id
  LEFT JOIN users u_ass_app ON u_ass_app.id = p.assigned_approver_id
`;

export const getNextRevision = (curRev) => {
  const curNum = parseInt(curRev, 10);
  const nextNum = Number.isInteger(curNum) && curNum >= 0 ? curNum + 1 : 1;
  return String(nextNum).padStart(2, '0');
};

export const getCyclesForPlan = async (db, plan) => {
  if (!plan) return [];

  // For non-draft plans that already have persisted cycles in vcc_plan_cycles, use them directly
  if (plan.status !== 'DRAFT' && plan.status !== 'REJECTED') {
    const { results: persistedCycles } = await db.prepare(`
      SELECT c.id, c.plan_id, c.plan_item_id, c.asset_id, c.cycle_seq, c.planned_month,
             c.baseline_planned_date, c.cycle_status, c.initial_cycle_id, c.plan_revision,
             w.required_due_date, w.scheduled_date, w.due_date,
             a.asset_code, a.name AS asset_name, a.model, a.serial_no,
             i.provider_name, i.responsible_dept, i.frequency_label
      FROM vcc_plan_cycles c
      JOIN vcc_assets a ON a.id = c.asset_id
      JOIN vcc_annual_plan_items i ON i.id = c.plan_item_id
      LEFT JOIN vcc_work_orders w ON (w.cycle_id = c.initial_cycle_id OR w.cycle_id = c.id) AND w.status != 'CANCELLED'
      WHERE c.plan_id = ?
      ORDER BY a.asset_code ASC, c.cycle_seq ASC
    `).bind(plan.id).all();

    if (persistedCycles && persistedCycles.length > 0) {
      return persistedCycles.map((c) => ({
        ...c,
        id: c.initial_cycle_id || c.id,
        initial_cycle_id: c.initial_cycle_id || c.id,
        required_due_date: c.required_due_date || c.baseline_planned_date,
        scheduled_date: c.scheduled_date || c.baseline_planned_date
      }));
    }
  }

  // Registry & plan items driven (combines persisted items with accurate cross-revision cycle identity)
  const { results: items } = await db.prepare(`
    SELECT i.*,
           a.asset_code, a.name AS asset_name, a.model, a.serial_no
    FROM vcc_annual_plan_items i
    JOIN vcc_assets a ON a.id = i.asset_id
    WHERE i.plan_id = ?
    ORDER BY i.sort_order ASC, a.asset_code ASC
  `).bind(plan.id).all();

  // Find existing cross-revision cycles for this year & department to preserve cycle identity
  const { results: existingCrossCycles } = await db.prepare(`
    SELECT c.id, c.asset_id, c.cycle_seq, c.initial_cycle_id, c.baseline_planned_date, c.planned_month
    FROM vcc_plan_cycles c
    JOIN vcc_annual_plans p ON p.id = c.plan_id
    WHERE p.plan_year = ? AND p.department = ?
    ORDER BY p.revision ASC, c.created_at ASC
  `).bind(plan.plan_year, plan.department).all();

  const crossCyclesByAsset = new Map();
  for (const cc of (existingCrossCycles || [])) {
    if (!crossCyclesByAsset.has(cc.asset_id)) {
      crossCyclesByAsset.set(cc.asset_id, []);
    }
    crossCyclesByAsset.get(cc.asset_id).push(cc);
  }

  const cycles = [];
  for (const item of (items || [])) {
    let months = [];
    try {
      months = typeof item.planned_months === 'string' ? JSON.parse(item.planned_months) : (item.planned_months || []);
    } catch {
      months = [];
    }
    const cleanMonths = months.filter((m) => Number.isInteger(m) && m >= 1 && m <= 12).sort((a, b) => a - b);

    let initialCycleIds = [];
    try {
      initialCycleIds = typeof item.initial_cycle_ids === 'string' ? JSON.parse(item.initial_cycle_ids) : (item.initial_cycle_ids || []);
    } catch {
      initialCycleIds = [];
    }

    const assetPriorCycles = crossCyclesByAsset.get(item.asset_id) || [];
    let seq = 0;
    for (const m of cleanMonths) {
      seq += 1;
      let initialCycleId = initialCycleIds[seq - 1] || null;
      let cycleId = initialCycleId;

      if (!initialCycleId) {
        // Find if an unmatched prior cycle had this month
        const matchPrior = assetPriorCycles.find((ac) => ac.planned_month === m);
        if (matchPrior) {
          initialCycleId = matchPrior.initial_cycle_id || matchPrior.id;
          cycleId = initialCycleId;
        } else {
          cycleId = crypto.randomUUID();
          initialCycleId = cycleId;
        }
      }

      let itemDueDates = [];
      try {
        itemDueDates = Array.isArray(item.due_dates) ? item.due_dates : JSON.parse(item.due_dates || '[]');
      } catch {
        itemDueDates = [];
      }
      const customItemDueDate = itemDueDates[seq - 1];
      const dueDate = (customItemDueDate && typeof customItemDueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(customItemDueDate))
        ? customItemDueDate
        : computeDueDateForMonth(plan.plan_year, m, plan.due_date_rule);
      cycles.push({
        id: cycleId,
        plan_id: plan.id,
        plan_item_id: item.id,
        asset_id: item.asset_id,
        cycle_seq: seq,
        planned_month: m,
        baseline_planned_date: dueDate,
        required_due_date: dueDate,
        scheduled_date: dueDate,
        cycle_status: 'PLANNED',
        initial_cycle_id: initialCycleId,
        plan_revision: plan.revision,
        asset_code: item.asset_code,
        asset_name: item.asset_name,
        model: item.model,
        serial_no: item.serial_no,
        provider_name: item.provider_name,
        responsible_dept: item.responsible_dept,
        frequency_label: item.frequency_label
      });
    }
  }

  return cycles;
};

export const computePlanDiff = async (db, targetPlan, basePlan) => {
  const targetList = await getCyclesForPlan(db, targetPlan);

  if (!basePlan) {
    const addedCycles = targetList.map((tc) => ({
      cycle_id: tc.id,
      initial_cycle_id: tc.initial_cycle_id || tc.id,
      asset_id: tc.asset_id,
      asset_code: tc.asset_code,
      asset_name: tc.asset_name,
      cycle_seq: tc.cycle_seq,
      diff_type: 'ADDED',
      planned_month: tc.planned_month,
      due_date: tc.baseline_planned_date,
      baseline_planned_date: tc.baseline_planned_date,
      required_due_date: tc.required_due_date,
      scheduled_date: tc.scheduled_date,
      provider_name: tc.provider_name
    }));

    return {
      target_plan: {
        id: targetPlan.id,
        plan_year: targetPlan.plan_year,
        department: targetPlan.department,
        revision: targetPlan.revision,
        status: targetPlan.status,
        effective_status: targetPlan.effective_status,
        revision_reason: targetPlan.revision_reason,
        title: targetPlan.title
      },
      base_plan: null,
      summary: {
        total_base_cycles: 0,
        total_target_cycles: targetList.length,
        confirmed_counts: {
          added: targetList.length,
          removed: 0,
          modified: 0,
          unchanged: 0
        },
        unresolved_conflicts_count: 0,
        added_count: targetList.length,
        removed_count: 0,
        modified_count: 0,
        unchanged_count: 0,
        has_changes: false,
        has_conflicts: false,
        can_reconcile: true,
        invariants_satisfied: true
      },
      confirmed: {
        added: addedCycles,
        removed: [],
        modified: [],
        unchanged: []
      },
      unresolved_conflicts: [],
      added: addedCycles,
      removed: [],
      modified: [],
      unchanged: [],
      conflicts: []
    };
  }

  const baseList = await getCyclesForPlan(db, basePlan);

  // Group cycles by asset_id
  const baseCyclesByAsset = new Map();
  for (const bc of baseList) {
    if (!baseCyclesByAsset.has(bc.asset_id)) {
      baseCyclesByAsset.set(bc.asset_id, []);
    }
    baseCyclesByAsset.get(bc.asset_id).push(bc);
  }

  const targetCyclesByAsset = new Map();
  for (const tc of targetList) {
    if (!targetCyclesByAsset.has(tc.asset_id)) {
      targetCyclesByAsset.set(tc.asset_id, []);
    }
    targetCyclesByAsset.get(tc.asset_id).push(tc);
  }

  const allAssetIds = new Set([
    ...baseCyclesByAsset.keys(),
    ...targetCyclesByAsset.keys()
  ]);

  const added = [];
  const removed = [];
  const modified = [];
  const unchanged = [];
  const conflicts = [];

  for (const assetId of allAssetIds) {
    const baseAssetList = [...(baseCyclesByAsset.get(assetId) || [])];
    const targetAssetList = [...(targetCyclesByAsset.get(assetId) || [])];

    const unmatchedBase = new Set(baseAssetList);
    const unmatchedTarget = new Set(targetAssetList);

    const pairCycles = (tc, bc) => {
      unmatchedTarget.delete(tc);
      unmatchedBase.delete(bc);

      const initialCycleId = bc.initial_cycle_id || bc.id;
      tc.initial_cycle_id = initialCycleId;

      const isMonthChanged = bc.planned_month !== tc.planned_month;
      const isDateChanged = bc.baseline_planned_date !== tc.baseline_planned_date;
      const isReqDueDateChanged = bc.required_due_date !== tc.required_due_date;
      const isScheduledDateChanged = bc.scheduled_date !== tc.scheduled_date;
      const isProviderChanged = bc.provider_name !== tc.provider_name;

      const isModified = isMonthChanged || isDateChanged || isReqDueDateChanged || isScheduledDateChanged || isProviderChanged;

      if (isModified) {
        modified.push({
          cycle_id: tc.id,
          initial_cycle_id: initialCycleId,
          asset_id: tc.asset_id,
          asset_code: tc.asset_code,
          asset_name: tc.asset_name,
          cycle_seq: tc.cycle_seq,
          diff_type: 'MODIFIED',
          is_compliance_impact: Boolean(isReqDueDateChanged),
          before: {
            planned_month: bc.planned_month,
            due_date: bc.baseline_planned_date,
            baseline_planned_date: bc.baseline_planned_date,
            required_due_date: bc.required_due_date,
            scheduled_date: bc.scheduled_date,
            provider_name: bc.provider_name
          },
          after: {
            planned_month: tc.planned_month,
            due_date: tc.baseline_planned_date,
            baseline_planned_date: tc.baseline_planned_date,
            required_due_date: tc.required_due_date,
            scheduled_date: tc.scheduled_date,
            provider_name: tc.provider_name
          },
          changes: {
            planned_month: isMonthChanged ? { before: bc.planned_month, after: tc.planned_month } : null,
            baseline_planned_date: isDateChanged ? { before: bc.baseline_planned_date, after: tc.baseline_planned_date } : null,
            required_due_date: isReqDueDateChanged ? { before: bc.required_due_date, after: tc.required_due_date } : null,
            scheduled_date: isScheduledDateChanged ? { before: bc.scheduled_date, after: tc.scheduled_date } : null,
            provider_name: isProviderChanged ? { before: bc.provider_name, after: tc.provider_name } : null
          }
        });
      } else {
        unchanged.push({
          cycle_id: tc.id,
          initial_cycle_id: initialCycleId,
          asset_id: tc.asset_id,
          asset_code: tc.asset_code,
          asset_name: tc.asset_name,
          cycle_seq: tc.cycle_seq,
          diff_type: 'UNCHANGED',
          planned_month: tc.planned_month,
          due_date: tc.baseline_planned_date,
          baseline_planned_date: tc.baseline_planned_date,
          required_due_date: tc.required_due_date,
          scheduled_date: tc.scheduled_date,
          provider_name: tc.provider_name
        });
      }
    };

    // Step 1: Match by explicit Primary Identity (initial_cycle_id)
    for (const tc of Array.from(unmatchedTarget)) {
      if (!tc.initial_cycle_id) continue;
      const matchedBc = Array.from(unmatchedBase).find(
        (bc) => (bc.initial_cycle_id && bc.initial_cycle_id === tc.initial_cycle_id) || bc.id === tc.initial_cycle_id
      );
      if (matchedBc) {
        pairCycles(tc, matchedBc);
      }
    }

    // Step 2: Match by exact Month & Due Date & Provider (Exact Identity Match)
    for (const tc of Array.from(unmatchedTarget)) {
      const matchedBc = Array.from(unmatchedBase).find(
        (bc) => bc.planned_month === tc.planned_month && bc.provider_name === tc.provider_name
      );
      if (matchedBc) {
        pairCycles(tc, matchedBc);
      }
    }

    // Step 3: Match by exact Month (Provider changed)
    for (const tc of Array.from(unmatchedTarget)) {
      const matchedBc = Array.from(unmatchedBase).find(
        (bc) => bc.planned_month === tc.planned_month
      );
      if (matchedBc) {
        pairCycles(tc, matchedBc);
      }
    }

    // Step 4: Handle Remaining Unmatched Cycles
    if (unmatchedBase.size === 1 && unmatchedTarget.size === 1) {
      // Exactly one cycle rescheduled on this asset - unambiguous
      const remainingTc = Array.from(unmatchedTarget)[0];
      const remainingBc = Array.from(unmatchedBase)[0];
      pairCycles(remainingTc, remainingBc);
    } else if (unmatchedBase.size >= 1 && unmatchedTarget.size >= 1) {
      // Ambiguity / Conflict detected: DO NOT GUESS OR PAIR BY ARRAY INDEX!
      const assetCode = targetAssetList[0]?.asset_code || baseAssetList[0]?.asset_code;
      const assetName = targetAssetList[0]?.asset_name || baseAssetList[0]?.asset_name;
      conflicts.push({
        conflict_id: crypto.randomUUID(),
        asset_id: assetId,
        asset_code: assetCode,
        asset_name: assetName,
        issue: 'AMBIGUOUS_CYCLE_MATCH',
        message: `พบความคลุมเครือในการจับคู่รอบการสอบเทียบของเครื่องมือ ${assetCode} เนื่องจากมีการเปลี่ยนหลายรอบพร้อมกันโดยไม่ระบุ initial_cycle_id ห้ามเดาจับคู่`,
        unresolved_base_cycles: Array.from(unmatchedBase).map((c) => ({
          cycle_id: c.id,
          initial_cycle_id: c.initial_cycle_id || c.id,
          planned_month: c.planned_month,
          due_date: c.baseline_planned_date
        })),
        unresolved_target_cycles: Array.from(unmatchedTarget).map((c) => ({
          cycle_id: c.id,
          planned_month: c.planned_month,
          due_date: c.baseline_planned_date
        }))
      });

      // Clear unmatched so they are not falsely added as ADDED or REMOVED
      unmatchedBase.clear();
      unmatchedTarget.clear();
    }

    // Any remaining in unmatchedTarget are truly ADDED
    for (const tc of unmatchedTarget) {
      added.push({
        cycle_id: tc.id,
        initial_cycle_id: tc.initial_cycle_id || tc.id,
        asset_id: tc.asset_id,
        asset_code: tc.asset_code,
        asset_name: tc.asset_name,
        cycle_seq: tc.cycle_seq,
        diff_type: 'ADDED',
        planned_month: tc.planned_month,
        due_date: tc.baseline_planned_date,
        baseline_planned_date: tc.baseline_planned_date,
        required_due_date: tc.required_due_date,
        scheduled_date: tc.scheduled_date,
        provider_name: tc.provider_name
      });
    }

    // Any remaining in unmatchedBase are truly REMOVED
    for (const bc of unmatchedBase) {
      removed.push({
        cycle_id: bc.id,
        initial_cycle_id: bc.initial_cycle_id || bc.id,
        asset_id: bc.asset_id,
        asset_code: bc.asset_code,
        asset_name: bc.asset_name,
        cycle_seq: bc.cycle_seq,
        diff_type: 'REMOVED',
        planned_month: bc.planned_month,
        due_date: bc.baseline_planned_date,
        baseline_planned_date: bc.baseline_planned_date,
        required_due_date: bc.required_due_date,
        scheduled_date: bc.scheduled_date,
        provider_name: bc.provider_name
      });
    }
  }

  const hasConflicts = conflicts.length > 0;
  const invariantsSatisfied =
    !hasConflicts &&
    baseList.length === (removed.length + modified.length + unchanged.length) &&
    targetList.length === (added.length + modified.length + unchanged.length);

  const summary = {
    total_base_cycles: baseList.length,
    total_target_cycles: targetList.length,
    confirmed_counts: {
      added: added.length,
      removed: removed.length,
      modified: modified.length,
      unchanged: unchanged.length
    },
    unresolved_conflicts_count: conflicts.length,
    added_count: added.length,
    removed_count: removed.length,
    modified_count: modified.length,
    unchanged_count: unchanged.length,
    has_changes: added.length > 0 || removed.length > 0 || modified.length > 0,
    has_conflicts: hasConflicts,
    can_reconcile: !hasConflicts,
    invariants_satisfied: invariantsSatisfied
  };

  return {
    target_plan: {
      id: targetPlan.id,
      plan_year: targetPlan.plan_year,
      department: targetPlan.department,
      revision: targetPlan.revision,
      status: targetPlan.status,
      effective_status: targetPlan.effective_status,
      revision_reason: targetPlan.revision_reason,
      title: targetPlan.title
    },
    base_plan: {
      id: basePlan.id,
      plan_year: basePlan.plan_year,
      department: basePlan.department,
      revision: basePlan.revision,
      status: basePlan.status,
      effective_status: basePlan.effective_status,
      title: basePlan.title
    },
    summary,
    confirmed: {
      added,
      removed,
      modified,
      unchanged
    },
    unresolved_conflicts: conflicts,
    added,
    removed,
    modified,
    unchanged,
    conflicts
  };
};

const fetchPlan = (db, id) =>
  db.prepare(`${PLAN_SELECT} WHERE p.id = ?`).bind(id).first();

const enrichPlanItem = (row, closedWoRows = []) => {
  const plannedMonths = (() => {
    try {
      return JSON.parse(row.planned_months || '[]');
    } catch {
      return [];
    }
  })();
  const dueDates = (() => {
    try {
      return JSON.parse(row.due_dates || '[]');
    } catch {
      return [];
    }
  })();
  const isGroup = Number(row.is_group) === 1;
  const groupNature = row.group_nature || 'LOGICAL_GROUP';
  const isLogicalGroup = isGroup && groupNature !== 'COMPOSITE_SET';
  const isCompositeSet = groupNature === 'COMPOSITE_SET';
  const isCalibratableUnit = !isLogicalGroup;

  const itemWos = closedWoRows.filter((w) => w.plan_item_id === row.id);
  const actualMonths = [...new Set(itemWos.map((w) => Number(w.planned_month)).filter((m) => m >= 1 && m <= 12))].sort((a, b) => a - b);
  const hasEvidence = itemWos.length > 0 && itemWos.every((w) => Boolean(w.certificate_no));
  return {
    ...row,
    is_group: isGroup ? 1 : 0,
    group_nature: groupNature,
    is_logical_group: isLogicalGroup,
    is_composite_set: isCompositeSet,
    is_calibratable_unit: isCalibratableUnit,
    planned_months: plannedMonths,
    due_dates: dueDates,
    // Highlighted months in the plan are NEVER proof of completion; actual execution requires a CLOSED work order + certificate.
    actual_months: actualMonths,
    has_evidence: hasEvidence,
    completion_status: actualMonths.length > 0 ? 'COMPLETED' : 'PLANNED_ONLY',
    // Logical group rows in the plan must be broken down into individual child assets before generating work orders.
    requires_child_selection: isLogicalGroup,
    work_order_ready: isCalibratableUnit && row.asset_status === 'ACTIVE',
    work_order_block_reason: isLogicalGroup
      ? 'เครื่องมือแบบกลุ่มจัดหมวดหมู่ต้องแยกรหัสเครื่องมือรายตัวก่อนสร้างใบสั่งงาน'
      : row.asset_status !== 'ACTIVE'
        ? 'เครื่องมือไม่ได้อยู่ในสถานะใช้งานปกติ (ACTIVE)'
        : null
  };
};

const fetchPlanItems = async (db, planId, planObj = null) => {
  const plan = planObj || await db.prepare('SELECT id, status, department, plan_year, due_date_rule FROM vcc_annual_plans WHERE id = ?').bind(planId).first();

  const { results } = await db.prepare(`
    SELECT i.*,
      a.asset_code,
      a.name AS asset_name,
      a.asset_type,
      a.serial_no,
      a.model,
      a.brand,
      a.location,
      a.department AS asset_department,
      a.is_group,
      a.group_nature,
      a.parent_id,
      a.composite_details,
      a.status AS asset_status,
      p.asset_code AS parent_asset_code,
      p.name AS parent_name,
      p.group_nature AS parent_group_nature,
      rd.name_th AS responsible_dept_name_th,
      (SELECT COUNT(*) FROM vcc_assets c WHERE c.parent_id = a.id AND c.status = 'ACTIVE') AS active_child_count
    FROM vcc_annual_plan_items i
    JOIN vcc_assets a ON a.id = i.asset_id
    LEFT JOIN vcc_assets p ON p.id = a.parent_id
    LEFT JOIN departments rd ON rd.code = i.responsible_dept
    WHERE i.plan_id = ?
    ORDER BY i.sort_order ASC, a.asset_code ASC
  `).bind(planId).all();

  const closedWoRes = await db
    .prepare("SELECT plan_item_id, planned_month, certificate_no FROM vcc_work_orders WHERE plan_id = ? AND status = 'CLOSED' AND result_status = 'PASS'")
    .bind(planId)
    .all()
    .catch(() => ({ results: [] }));
  const closedWoRows = closedWoRes.results || [];

  if (!plan || (plan.status !== 'DRAFT' && plan.status !== 'REJECTED')) {
    return results.map((row) => enrichPlanItem(row, closedWoRows));
  }

  // Registry-driven: combine persisted items with all eligible assets in plan.department
  const { results: eligibleAssets } = await db.prepare(`
    SELECT a.*,
      p.asset_code AS parent_asset_code,
      p.name AS parent_name,
      p.group_nature AS parent_group_nature,
      d.name_th AS department_name_th,
      (SELECT COUNT(*) FROM vcc_assets c WHERE c.parent_id = a.id AND c.status = 'ACTIVE') AS active_child_count
    FROM vcc_assets a
    LEFT JOIN vcc_assets p ON p.id = a.parent_id
    LEFT JOIN departments d ON d.code = a.department
    WHERE a.department = ? AND a.status IN ('ACTIVE', 'ON_HOLD', 'UNDER_REPAIR')
      AND (a.is_group = 0 OR a.group_nature = 'COMPOSITE_SET')
    ORDER BY a.asset_code ASC
  `).bind(plan.department).all();

  const persistedByAssetId = new Map(results.map((r) => [r.asset_id, r]));
  const combined = [];

  for (const item of results) {
    if (item.asset_status !== 'RETIRED') {
      combined.push(enrichPlanItem({ ...item, is_persisted: 1 }, closedWoRows));
    }
  }

  for (const asset of eligibleAssets) {
    if (!persistedByAssetId.has(asset.id)) {
      const virtualRow = {
        id: `virtual-${asset.id}`,
        plan_id: planId,
        asset_id: asset.id,
        provider_name: 'ทวนสอบภายใน',
        frequency_label: 'รายปี',
        planned_months: '[]',
        due_dates: '[]',
        responsible_dept: asset.department,
        responsible_label: '',
        remarks: '',
        sort_order: 9999,
        is_persisted: 0,
        asset_code: asset.asset_code,
        asset_name: asset.name,
        asset_type: asset.asset_type,
        serial_no: asset.serial_no || '',
        model: asset.model || '',
        location: asset.location || '',
        asset_department: asset.department,
        is_group: Number(asset.is_group) === 1 ? 1 : 0,
        group_nature: asset.group_nature || 'LOGICAL_GROUP',
        parent_id: asset.parent_id || null,
        composite_details: asset.composite_details || '',
        asset_status: asset.status,
        parent_asset_code: asset.parent_asset_code || null,
        parent_name: asset.parent_name || null,
        parent_group_nature: asset.parent_group_nature || null,
        responsible_dept_name_th: asset.department_name_th || asset.department,
        active_child_count: asset.active_child_count || 0
      };
      combined.push(enrichPlanItem(virtualRow, closedWoRows));
    }
  }

  return combined.sort((a, b) => {
    const sA = (a.sort_order ?? 9999) < 9000 ? a.sort_order : 9000;
    const sB = (b.sort_order ?? 9999) < 9000 ? b.sort_order : 9000;
    if (sA !== sB) return sA - sB;
    return (a.asset_code || '').localeCompare(b.asset_code || '');
  });
};

export const registerVccPlanRoutes = (app, { requireAuth, audit }) => {
  // Settings: calibration providers & schedule/approval rules (configurable by DCC)
  app.get('/api/vcc/plan-settings', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const [providers, planSettings, documentProfiles] = await Promise.all([
      loadProviders(db),
      loadPlanSettings(db),
      loadDocumentProfiles(db)
    ]);
    const thresholds = await getThresholds(db, planSettings.approval_doc_type);
    return c.json({ providers, planSettings, thresholds, documentProfiles });
  });

  app.put('/api/vcc/plan-settings', requireAuth, requireDccOnly, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));

    const beforeProviders = await loadProviders(db);
    const beforeSettings = await loadPlanSettings(db);

    let nextProviders = beforeProviders;
    if (body.providers !== undefined) {
      if (!Array.isArray(body.providers) || body.providers.length === 0 || body.providers.length > 100) {
        return c.json({ error: 'กรุณาระบุหน่วยงาน/วิธีทวนสอบอย่างน้อย 1 รายการ' }, 400);
      }
      const cleaned = body.providers.map((p) => clean(p, 150));
      if (cleaned.some((p) => !p) || new Set(cleaned).size !== cleaned.length) {
        return c.json({ error: 'ชื่อหน่วยงาน/วิธีทวนสอบต้องไม่ว่าง และห้ามซ้ำกัน' }, 400);
      }
      nextProviders = cleaned;
    }

    let nextSettings = { ...beforeSettings };
    if (body.planSettings !== undefined && typeof body.planSettings === 'object' && body.planSettings !== null) {
      const docCode = clean(body.planSettings.default_doc_code ?? nextSettings.default_doc_code, 50);
      const approvalDocType = clean(body.planSettings.approval_doc_type ?? nextSettings.approval_doc_type, 20)?.toUpperCase();
      const dueDateRule = String(body.planSettings.due_date_rule ?? nextSettings.due_date_rule).toUpperCase();
      if (!docCode) return c.json({ error: 'รหัสเอกสารเริ่มต้นไม่ถูกต้อง' }, 400);
      if (!approvalDocType) return c.json({ error: 'รหัสประเภทเอกสารใน Approval Matrix ไม่ถูกต้อง' }, 400);
      if (!DUE_DATE_RULES.includes(dueDateRule)) {
        return c.json({ error: 'กติกาคำนวณวันครบกำหนดไม่ถูกต้อง (ต้องเป็น END_OF_MONTH หรือ START_OF_MONTH)' }, 400);
      }
      const matrixRow = await db.prepare('SELECT doc_type FROM approval_matrix WHERE doc_type = ?').bind(approvalDocType).first();
      if (!matrixRow) {
        return c.json({ error: `ไม่พบรหัสประเภทเอกสาร ${approvalDocType} ในตาราง Approval Matrix` }, 400);
      }
      nextSettings = {
        default_doc_code: docCode,
        approval_doc_type: approvalDocType,
        due_date_rule: dueDateRule
      };
    }

    await db.batch([
      db.prepare(`INSERT INTO settings (key, value, updated_by) VALUES ('vcc_calibration_providers', ?, ?)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = ${NOW}, updated_by = excluded.updated_by`)
        .bind(JSON.stringify(nextProviders), user.id),
      db.prepare(`INSERT INTO settings (key, value, updated_by) VALUES ('vcc_plan_settings', ?, ?)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = ${NOW}, updated_by = excluded.updated_by`)
        .bind(JSON.stringify(nextSettings), user.id),
      audit(db, user.id, 'VCC_PLAN_SETTINGS_UPDATED', {
        before: { providers: beforeProviders, planSettings: beforeSettings },
        after: { providers: nextProviders, planSettings: nextSettings }
      })
    ]);

    const thresholds = await getThresholds(db, nextSettings.approval_doc_type);
    const documentProfiles = await loadDocumentProfiles(db);
    return c.json({ providers: nextProviders, planSettings: nextSettings, thresholds, documentProfiles });
  });

  // Department Document Profiles: Query profiles and eligible Central RBAC candidate assignees
  app.get('/api/vcc/document-profiles', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const profiles = await loadDocumentProfiles(db);

    const { results: rawUsers } = await db.prepare(`
      SELECT id, name, position, primary_department, departments, approval_level, status
      FROM users
      WHERE status = 'ACTIVE'
      ORDER BY primary_department ASC, approval_level DESC, name ASC
    `).all();

    const activeUsers = (rawUsers || []).map((u) => ({
      id: u.id,
      name: u.name,
      position: u.position,
      department: u.department,
      departments: getUserDepartments(u),
      approval_level: Number(u.approval_level || 0),
      status: u.status
    }));

    const candidates = {};
    for (const [dept, profile] of Object.entries(profiles)) {
      const levels = await vccProfileThresholds(db, profile);
      candidates[dept] = {
        reviewers: activeUsers.filter((u) => u.departments.includes(profile.reviewer_dept) && u.approval_level >= levels.required_reviewer_level),
        approvers: activeUsers.filter((u) => u.departments.includes(profile.approver_dept) && u.approval_level >= levels.required_approver_level),
        preparers: activeUsers.filter((u) => u.departments.includes(dept) && u.approval_level >= levels.min_requester_level)
      };
    }

    const readiness = {};
    for (const [dept, profile] of Object.entries(profiles)) readiness[dept] = await vccProfileReadiness(db, profile);

    const { results: activeDepts } = await db.prepare("SELECT code, name_th FROM departments WHERE status = 'ACTIVE' ORDER BY code ASC").all();
    const { results: activeForms } = await db.prepare(`
      SELECT id, doc_code, revision, name, department, effective_date
      FROM documents
      WHERE doc_type = 'FM' AND status = 'EFFECTIVE' AND effective_date IS NOT NULL AND date(effective_date) <= date('now', '+7 hours')
      ORDER BY doc_code ASC, revision DESC
    `).all();

    return c.json({
      profiles,
      candidates,
      allActiveUsers: activeUsers,
      readiness,
      departments: activeDepts || [],
      forms: activeForms || [],
      policy: await vccProfileThresholds(db),
      canManage: await canManageModule(db, c.get('user'), 'vcc')
    });
  });

  // Department Document Profiles: Update profile for a specific department (DCC Admin or module manager)
  app.put('/api/vcc/document-profiles/:dept', requireAuth, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const department = String(c.req.param('dept') || '').toUpperCase().trim();
    const canManage = (await canManageModule(db, user, 'vcc')) || Boolean(user?.isDcc);
    if (!canManage) {
      return c.json({ error: 'เฉพาะ DCC หรือผู้ได้รับมอบหมายสิทธิ์จัดการ VCC เท่านั้นที่สามารถตั้งค่าส่วนนี้ได้' }, 403);
    }
    const body = await c.req.json().catch(() => ({}));
    const reason = (typeof body.reason === 'string' && body.reason.trim()) ? body.reason.trim() : 'บันทึกการตั้งค่าโปรไฟล์เอกสาร VCC';

    if (!await db.prepare("SELECT 1 FROM departments WHERE code=? AND status='ACTIVE'").bind(department).first()) {
      return c.json({ error: 'ไม่พบแผนกที่เปิดใช้งานในข้อมูลกลาง' }, 404);
    }

    const profiles = await loadVccProfiles(db);
    const before = profiles[department] || null;
    const profile = {};

    profile.document_code = typeof body.document_code === 'string' && body.document_code.trim() && body.document_code.trim().length <= 100
      ? body.document_code.trim()
      : (before?.document_code || `VCC-AP-${department}-2026`);
    profile.revision = typeof body.revision === 'string' && body.revision.trim() && body.revision.trim().length <= 100
      ? body.revision.trim()
      : (before?.revision || '01');

    for (const field of ['reviewer_dept', 'approver_dept']) {
      if (typeof body[field] !== 'string' || !body[field].trim() || body[field].length > 100) {
        return c.json({ error: 'กรุณาระบุแผนกของผู้รับผิดชอบให้ครบถ้วน' }, 400);
      }
      profile[field] = body[field].trim();
    }

    for (const stage of ['reviewer', 'approver']) {
      if (!await db.prepare("SELECT 1 FROM departments WHERE code=? AND status='ACTIVE'").bind(profile[`${stage}_dept`]).first()) {
        return c.json({ error: `แผนก${stage === 'reviewer' ? 'ผู้ทบทวน' : 'ผู้อนุมัติ'}ไม่พร้อมใช้งานในข้อมูลกลาง` }, 422);
      }
    }

    const floor = await vccProfileThresholds(db, before || {});
    for (const [field, min] of [
      ['min_preparer_level', floor.min_requester_level],
      ['required_reviewer_level', floor.required_reviewer_level],
      ['required_approver_level', floor.required_approver_level]
    ]) {
      const val = Number(body[field]);
      if (!Number.isInteger(val) || val < min || val > 8) {
        return c.json({ error: `ระดับอนุมัติของ ${field} ต้องไม่ต่ำกว่า L${min} และไม่เกิน L8` }, 422);
      }
      profile[field] = val;
    }

    profile.assigned_reviewer_id = typeof body.assigned_reviewer_id === 'string' && body.assigned_reviewer_id.trim() ? body.assigned_reviewer_id.trim() : null;
    profile.assigned_approver_id = typeof body.assigned_approver_id === 'string' && body.assigned_approver_id.trim() ? body.assigned_approver_id.trim() : null;

    if (profile.assigned_reviewer_id && profile.assigned_reviewer_id === profile.assigned_approver_id) {
      return c.json({ error: 'ผู้ทบทวนและผู้อนุมัติต้องไม่เป็นบุคคลเดียวกัน (Segregation of Duties)' }, 422);
    }

    const form = await controlledVccForm(db, profile);
    profile.form_doc_id = body.form_doc_id !== undefined ? body.form_doc_id : (form?.id || before?.form_doc_id || null);
    profile.document_id = form?.id || null;
    profile.title_th = form?.name || (typeof body.title_th === 'string' && body.title_th.trim() ? body.title_th.trim() : (before?.title_th || `แผนการทวนสอบเครื่องมือประจำปี (${department})`));
    profile.form_issue_date = form?.effective_date || (typeof body.form_issue_date === 'string' && body.form_issue_date.trim() ? body.form_issue_date.trim() : (before?.form_issue_date || null));

    const readiness = await vccProfileReadiness(db, profile);
    if (readiness.status !== 'READY') {
      return c.json({ error: readiness.issues.join(' / '), code: readiness.status }, 422);
    }

    const newProfiles = { ...profiles, [department]: profile };
    const statements = [
      db.prepare(`UPDATE settings SET value = ?, updated_by = ?, updated_at = ${NOW} WHERE key = 'vcc_document_profiles'`)
        .bind(JSON.stringify(newProfiles), user.id),
      audit(db, user.id, 'VCC_DOCUMENT_PROFILE_UPDATED', {
        department,
        before,
        after: profile,
        reason
      })
    ];

    statements.push(
      db.prepare(`UPDATE module_configuration SET version = version + 1, updated_by = ?, updated_at = ${NOW} WHERE module_id = 'vcc'`)
        .bind(user.id)
    );

    await db.batch(statements);
    return c.json({ success: true, profile, readiness });
  });

  app.get('/api/vcc/plans', requireAuth, requireVccAccess, async (c) => {
    const status = (c.req.query('status') || 'DRAFT').toUpperCase();
    if (!PLAN_STATUSES.includes(status)) {
      return c.json({ error: 'สถานะแผนประจำปีไม่ถูกต้อง' }, 400);
    }
    const yearParam = c.req.query('year');
    const department = clean(c.req.query('department'), 20)?.toUpperCase();

    const clauses = ['p.status = ?'];
    const args = [status];

    const user = c.get('user');
    const scope = vccDeptScopeSql(user, 'p.department');
    if (scope) {
      clauses.push(`(${scope.sql} OR p.assigned_reviewer_id = ? OR p.assigned_approver_id = ?)`);
      args.push(...scope.args, user.id, user.id);
    }

    if (yearParam !== undefined && yearParam !== '') {
      const yr = Number(yearParam);
      if (!Number.isInteger(yr) || yr < 2000 || yr > 2100) {
        return c.json({ error: 'ปีของแผนประจำปีไม่ถูกต้อง' }, 400);
      }
      clauses.push('p.plan_year = ?');
      args.push(yr);
    }
    if (department && department !== 'MY_DEPTS') {
      clauses.push('p.department = ?');
      args.push(department);
    }

    const sql = `${PLAN_SELECT} WHERE ${clauses.join(' AND ')} ORDER BY p.plan_year DESC, p.department ASC, p.revision DESC`;
    const { results } = await c.env.DB.prepare(sql).bind(...args).all();
    const decide = await getPlanDecisionCheck(c.env.DB);
    return c.json({ plans: results.map((plan) => ({ ...plan, allowedActions: planActions(decide,user,plan) })) });
  });

  app.get('/api/vcc/plans/:id', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const id = c.req.param('id');
    const plan = await fetchPlan(db, id);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    const user = c.get('user');
    const isAssigned = Boolean((plan.assigned_reviewer_id && plan.assigned_reviewer_id === user.id) ||
      (plan.assigned_approver_id && plan.assigned_approver_id === user.id));
    if (!canReadVccDepartment(user, plan.department) && !isAssigned) return c.json(VCC_DEPT_FORBIDDEN, 403);

    const [items, planSettings, { results: rawHistory }] = await Promise.all([
      fetchPlanItems(db, id),
      loadPlanSettings(db),
      db.prepare(`
        SELECT a.id, a.at, a.actor_id, a.action, a.details, u.name AS actor_name
        FROM audit_log a
        LEFT JOIN users u ON u.id = a.actor_id
        WHERE a.action GLOB 'VCC_PLAN_*'
          AND json_extract(a.details, '$.plan_id') = ?
        ORDER BY a.id DESC
      `).bind(id).all()
    ]);

    const thresholds = await getThresholds(db, planSettings.approval_doc_type);
    const history = rawHistory.map((h) => ({
      ...h,
      details: h.details ? JSON.parse(h.details) : null
    }));

    plan.allowedActions = planActions(await getPlanDecisionCheck(db), user, plan);
    return c.json({ plan, items, thresholds: await vccProfileThresholds(db, await planPolicy(db,plan) || {}), history });
  });

  app.post('/api/vcc/plans', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));

    const planYear = Number(body.plan_year);
    if (!Number.isInteger(planYear) || planYear < 2000 || planYear > 2100) {
      return c.json({ error: 'กรุณาระบุปีของแผนประจำปีให้ถูกต้อง (ค.ศ. 2000-2100)' }, 400);
    }
    const department = clean(body.department, 20)?.toUpperCase();
    if (!department) return c.json({ error: 'กรุณาระบุแผนกเจ้าของแผน' }, 400);

    const deptRow = await db.prepare("SELECT code FROM departments WHERE code = ? AND status = 'ACTIVE'").bind(department).first();
    if (!deptRow) return c.json({ error: 'ไม่พบแผนกที่ระบุใน Master Data' }, 400);

    if (!await canCreateVccDepartment(db, department)) {
      return c.json({ code: 'DEPARTMENT_DISABLED', error: 'แผนกนี้ปิดรับทะเบียนและแผนใหม่แล้ว งานเดิมยังดำเนินการต่อได้' }, 403);
    }

    const deptProfile = await getDocumentProfileForDept(db, department);
    if (!getUserDepartments(user).includes(department)) return c.json({ error: `ผู้จัดทำต้องสังกัดแผนกเจ้าของแผน (${department}) เท่านั้น` }, 403);
    const levels = await vccProfileThresholds(db, deptProfile || {});
    const minPrepLevel = levels.min_requester_level;
    if (Number(user.approval_level) < minPrepLevel) return c.json({ error: `ผู้จัดทำแผนต้องมีระดับอนุมัติตั้งแต่ L${minPrepLevel} ขึ้นไป` }, 403);
    const controlledForm = await controlledVccForm(db, deptProfile);

    const planSettings = await loadPlanSettings(db);
    const defaultDocCode = `VCC-AP-${department}-${planYear}`;
    // The browser may ask for the plan's own code, but only the one the server would issue; any other value is ignored.
    const requestedCode = clean(body.document_code, 50)?.toUpperCase();
    const documentCode = (requestedCode === defaultDocCode ? defaultDocCode : null) || deptProfile?.document_code || defaultDocCode;
    const revision = clean(body.revision, 10) || deptProfile?.revision || '01';
    const formIssueDate = controlledForm?.effective_date || null;
    const defaultTitle = deptProfile?.title_th ? `${deptProfile.title_th} ${planYear}` : `แผนการทวนสอบเครื่องมือประจำปี ${planYear}`;
    const title = clean(body.title, 300) || defaultTitle;
    const dueDateRule = String(body.due_date_rule ?? planSettings.due_date_rule).toUpperCase();

    if (!documentCode || !revision || !title) {
      return c.json({ error: 'กรุณาระบุรหัสเอกสาร ครั้งที่แก้ไข และชื่อแผนให้ครบถ้วน' }, 400);
    }
    if (!DUE_DATE_RULES.includes(dueDateRule)) {
      return c.json({ error: 'กติกาคำนวณวันครบกำหนดไม่ถูกต้อง' }, 400);
    }

    const assignedReviewerId = deptProfile?.assigned_reviewer_id || clean(body.assigned_reviewer_id, 100) || null;
    const assignedApproverId = deptProfile?.assigned_approver_id || clean(body.assigned_approver_id, 100) || null;

    // Historical Profile Snapshot: Immutable record of document profile configuration at creation
    const profileSnapshot = JSON.stringify({
      ...deptProfile,
      department,
      document_code: documentCode,
      dcc_doc_code: deptProfile?.document_code || null,
      dcc_doc_revision: deptProfile?.revision || null,
      revision: deptProfile?.revision || revision,
      form_issue_date: formIssueDate,
      title_th: deptProfile?.title_th || title,
      min_preparer_level: minPrepLevel,
      reviewer_dept: deptProfile?.reviewer_dept || department,
      approver_dept: deptProfile?.approver_dept || 'QA',
      required_reviewer_level: levels.required_reviewer_level || 4,
      required_approver_level: levels.required_approver_level || 5,
      assigned_reviewer_id: assignedReviewerId,
      assigned_approver_id: assignedApproverId,
      snapshot_at: new Date().toISOString()
    });

    const id = crypto.randomUUID();
    const details = {
      plan_id: id,
      plan_year: planYear,
      department,
      document_code: documentCode,
      revision,
      title,
      due_date_rule: dueDateRule,
      assigned_reviewer_id: assignedReviewerId,
      assigned_approver_id: assignedApproverId,
      form_issue_date: formIssueDate,
      status: 'DRAFT'
    };

    try {
      await db.batch([
        db.prepare(`
          INSERT INTO vcc_annual_plans (
            id, plan_year, department, document_code, revision, title, status, effective_status,
            is_current, due_date_rule, created_by, updated_by, prepared_by,
            assigned_reviewer_id, assigned_approver_id, form_issue_date, profile_snapshot
          ) VALUES (?, ?, ?, ?, ?, ?, 'DRAFT', 'PENDING', 0, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          id, planYear, department, documentCode, revision, title, dueDateRule,
          user.id, user.id, user.id, assignedReviewerId, assignedApproverId, formIssueDate, profileSnapshot
        ),
        audit(db, user.id, 'VCC_PLAN_CREATED', details)
      ]);
    } catch (err) {
      if (isUnique(err)) {
        return c.json({ error: `แผนประจำปี ${planYear} ของแผนก ${department} (Rev.${revision}) มีอยู่ในระบบแล้ว` }, 409);
      }
      throw err;
    }

    return c.json({ plan: await fetchPlan(db, id) }, 201);
  });

  app.put('/api/vcc/plans/:id', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const id = c.req.param('id');
    const existing = await fetchPlan(db, id);
    if (!existing) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    if (!isUserAuthorizedForPlanDept(user, existing.department)) {
      return c.json({ error: 'เฉพาะผู้ใช้งานที่สังกัดแผนกของแผน หรือ DCC/QMR เท่านั้นที่สามารถแก้ไขข้อมูลแผนได้' }, 403);
    }
    if (existing.status !== 'DRAFT' && existing.status !== 'REJECTED') {
      return c.json({ error: 'แก้ไขข้อมูลแผนได้เฉพาะสถานะร่าง (DRAFT) หรือส่งกลับแก้ไข (REJECTED) เท่านั้น' }, 409);
    }

    const body = await c.req.json().catch(() => ({}));
    const title = body.title !== undefined ? clean(body.title, 300) : existing.title;
    // The code is issued by the server when the plan is created; a draft edit cannot rename the controlled document.
    const documentCode = existing.document_code;
    const revision = body.revision !== undefined ? clean(body.revision, 10) : existing.revision;
    const dueDateRule = body.due_date_rule !== undefined ? String(body.due_date_rule).toUpperCase() : existing.due_date_rule;

    if (!title || !documentCode || !revision) {
      return c.json({ error: 'ข้อมูลหัวแผนไม่ครบถ้วน' }, 400);
    }
    if (!DUE_DATE_RULES.includes(dueDateRule)) {
      return c.json({ error: 'กติกาคำนวณวันครบกำหนดไม่ถูกต้อง' }, 400);
    }

    const statements = [
      db.prepare(`
        UPDATE vcc_annual_plans
        SET title = ?, document_code = ?, revision = ?, due_date_rule = ?, updated_at = ${NOW}, updated_by = ?
        WHERE id = ?
      `).bind(title, documentCode, revision, dueDateRule, user.id, id)
    ];

    // If due_date_rule changed, recalculate due_dates for all items in this plan
    if (dueDateRule !== existing.due_date_rule) {
      const items = await fetchPlanItems(db, id);
      for (const item of items) {
        const recomputed = computeDueDates(existing.plan_year, item.planned_months, dueDateRule);
        statements.push(
          db.prepare(`UPDATE vcc_annual_plan_items SET due_dates = ?, updated_at = ${NOW}, updated_by = ? WHERE id = ?`)
            .bind(JSON.stringify(recomputed), user.id, item.id)
        );
      }
    }

    statements.push(
      audit(db, user.id, 'VCC_PLAN_UPDATED', {
        plan_id: id,
        before: {
          title: existing.title,
          document_code: existing.document_code,
          revision: existing.revision,
          due_date_rule: existing.due_date_rule
        },
        after: { title, document_code: documentCode, revision, due_date_rule: dueDateRule }
      })
    );

    try {
      await db.batch(statements);
    } catch (err) {
      if (isUnique(err)) {
        return c.json({ error: 'ครั้งที่แก้ไข (Revision) ซ้ำกับแผนที่มีอยู่แล้ว' }, 409);
      }
      throw err;
    }

    return c.json({ plan: await fetchPlan(db, id), items: await fetchPlanItems(db, id) });
  });

  // Delete a draft or returned annual plan (restricted to owning dept L4+ or DCC)
  app.delete('/api/vcc/plans/:id', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const id = c.req.param('id');
    const plan = await fetchPlan(db, id);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);

    // State Guard: Only DRAFT or REJECTED/RETURNED
    if (plan.status !== 'DRAFT' && plan.status !== 'REJECTED' && plan.status !== 'RETURNED') {
      return c.json({ error: 'ไม่อนุญาตให้ลบแผนงานที่อยู่ระหว่างการอนุมัติหรือมีผลบังคับใช้แล้ว' }, 400);
    }

    // RBAC: Owning department (L4+) or DCC Admin
    const isDccUser = Boolean(user.isDcc || user.is_dcc);
    const level = Number(user.approval_level ?? user.approvalLevel ?? 0);
    const depts = getUserDepartments(user);
    const isDeptL4Plus = depts.includes(String(plan.department || '').toUpperCase()) && level >= 4;

    if (!isDccUser && !isDeptL4Plus) {
      return c.json({ error: 'เฉพาะผู้รับผิดชอบของแผนกนั้น (ระดับ L4 ขึ้นไป) หรือ DCC เท่านั้นที่สามารถลบแผนงานได้' }, 403);
    }

    const body = await c.req.json().catch(() => ({}));
    const reason = typeof body.reason === 'string' ? clean(body.reason, 500) : '';
    if (!reason) {
      return c.json({ error: 'กรุณาระบุเหตุผลการลบแผนงาน' }, 400);
    }

    const statements = [
      db.prepare('DELETE FROM vcc_plan_cycles WHERE plan_id = ?').bind(id),
      db.prepare('DELETE FROM vcc_annual_plan_items WHERE plan_id = ?').bind(id),
      db.prepare('DELETE FROM vcc_annual_plans WHERE id = ?').bind(id),
      audit(db, user.id, 'VCC_PLAN_DELETED', {
        plan_id: id,
        plan_year: plan.plan_year,
        department: plan.department,
        document_code: plan.document_code,
        revision: plan.revision,
        status: plan.status,
        reason
      })
    ];

    // Guarantee parent plan remains CURRENT if deleting a revision
    if (plan.parent_plan_id) {
      statements.push(
        db.prepare(`
          UPDATE vcc_annual_plans
          SET is_current = 1, effective_status = 'CURRENT', updated_at = ${NOW}
          WHERE id = ? AND status = 'APPROVED'
        `).bind(plan.parent_plan_id)
      );
    }

    await db.batch(statements);

    return c.json({ success: true, message: 'ลบแผนงานฉบับร่างเรียบร้อยแล้ว', deleted_id: id });
  });

  // Add or update a schedule item in an annual plan
  app.post('/api/vcc/plans/:id/items', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const planId = c.req.param('id');
    const plan = await fetchPlan(db, planId);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    if (!isUserAuthorizedForPlanDept(user, plan.department)) {
      return c.json({ error: 'เฉพาะผู้ใช้งานที่สังกัดแผนกของแผน หรือ DCC/QMR เท่านั้นที่สามารถแก้ไขรายการในแผนได้' }, 403);
    }
    if (plan.status !== 'DRAFT' && plan.status !== 'REJECTED') {
      return c.json({ error: 'เพิ่มหรือแก้ไขรายการในแผนได้เฉพาะสถานะร่าง (DRAFT) หรือส่งกลับแก้ไข (REJECTED) เท่านั้น' }, 409);
    }

    const body = await c.req.json().catch(() => ({}));
    const assetId = clean(body.asset_id, 100);
    const providerName = clean(body.provider_name, 150);
    const frequencyLabel = clean(body.frequency_label ?? 'รายปี', 100);
    const plannedMonths = parsePlannedMonths(body.planned_months);
    const responsibleDept = clean(body.responsible_dept, 20)?.toUpperCase();
    const rawResponsibleLabel = cleanOpt(body.responsible_label ?? body.responsible_person, 150);
    const responsibleLabel = rawResponsibleLabel === null ? null : (rawResponsibleLabel || 'Supervisor');
    const remarks = cleanOpt(body.remarks, 500);
    const mpe = cleanOpt(body.mpe, 150);
    const acceptanceCriteria = cleanOpt(body.acceptance_criteria, 255);
    const calibrationPoints = cleanOpt(body.calibration_points, 255);
    const sortOrder = Number.isInteger(Number(body.sort_order)) ? Number(body.sort_order) : 0;

    if (!assetId) return c.json({ error: 'กรุณาเลือกเครื่องมือจากทะเบียนเครื่องมือ' }, 400);
    if (!providerName) return c.json({ error: 'กรุณาระบุสถาบัน/หน่วยงานที่ทวนสอบ' }, 400);
    if (!frequencyLabel) return c.json({ error: 'กรุณาระบุความถี่ในการทวนสอบ' }, 400);
    if (plannedMonths === null) return c.json({ error: 'ข้อมูลเดือนที่วางแผนไม่ถูกต้อง' }, 400);
    if (plannedMonths.length === 0 && !remarks) {
      return c.json({ error: 'กรุณาเลือกเดือนที่วางแผนอย่างน้อย 1 เดือน (1-12) หรือระบุเหตุผลที่ไม่วางแผน' }, 400);
    }
    if (!responsibleDept) return c.json({ error: 'กรุณาระบุแผนกผู้รับผิดชอบ' }, 400);
    if (responsibleLabel === null || remarks === null) {
      return c.json({ error: 'ข้อมูลผู้รับผิดชอบหรือหมายเหตุยาวเกินกำหนด' }, 400);
    }

    const [asset, deptRow] = await Promise.all([
      db.prepare('SELECT * FROM vcc_assets WHERE id = ?').bind(assetId).first(),
      db.prepare("SELECT code FROM departments WHERE code = ? AND status = 'ACTIVE'").bind(responsibleDept).first()
    ]);
    if (!asset) return c.json({ error: 'ไม่พบเครื่องมือที่ระบุในทะเบียนเครื่องมือ' }, 404);
    if (Number(asset.is_group) === 1 && asset.group_nature !== 'COMPOSITE_SET') {
      return c.json({ error: 'ยกเลิกการเพิ่มกลุ่มเครื่องมือแม่เข้าแผนประจำปีแล้ว กรุณาเลือกเครื่องมือวัดรายตัวหรือชุดเครื่องมือจริง' }, 400);
    }
    // ON_HOLD / UNDER_REPAIR assets are listed in the plan scope and need a reason before submit, so a reason with no months is accepted for them; planning months stays ACTIVE-only.
    const reasonOnlyForPausedAsset = plannedMonths.length === 0 && ['ON_HOLD', 'UNDER_REPAIR'].includes(asset.status);
    if (asset.status !== 'ACTIVE' && !reasonOnlyForPausedAsset) {
      return c.json({ error: 'ไม่สามารถเพิ่มเครื่องมือที่ไม่ได้ใช้งานปกติ (ACTIVE) เข้าแผนประจำปีได้' }, 400);
    }
    if (!deptRow) return c.json({ error: 'ไม่พบแผนกผู้รับผิดชอบใน Master Data' }, 400);

    const inputDueDates = Array.isArray(body.due_dates) ? body.due_dates : null;
    const dueDates = plannedMonths.map((m, idx) => {
      const customDate = inputDueDates ? inputDueDates[idx] : null;
      if (customDate && typeof customDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(customDate)) {
        const [y, mm, dd] = customDate.split('-').map(Number);
        if (y === Number(plan.plan_year) && mm === m) {
          const maxDay = new Date(Date.UTC(y, mm, 0)).getUTCDate();
          if (dd >= 1 && dd <= maxDay) {
            return customDate;
          }
        }
      }
      return computeDueDateForMonth(plan.plan_year, m, plan.due_date_rule || 'END_OF_MONTH');
    });
    const existingItem = await db.prepare('SELECT * FROM vcc_annual_plan_items WHERE plan_id = ? AND asset_id = ?')
      .bind(planId, assetId)
      .first();

    // Guard: Prevent removing a planned month that already has a CLOSED or IN_PROGRESS work order (unless explicit initial_cycle_ids remapping is supplied)
    if (existingItem && !Array.isArray(body.initial_cycle_ids) && !Array.isArray(body.cycles)) {
      let prevMonths = [];
      try { prevMonths = JSON.parse(existingItem.planned_months || '[]'); } catch { prevMonths = []; }
      const removedMonths = prevMonths.filter((pm) => !plannedMonths.includes(pm));
      if (removedMonths.length > 0) {
        const { results: lockedWos } = await db.prepare(`
          SELECT wo_code, status, planned_month
          FROM vcc_work_orders
          WHERE asset_id = ?
            AND (plan_year = ? OR substr(due_date, 1, 4) = ?)
            AND status IN ('CLOSED', 'IN_PROGRESS')
        `).bind(assetId, plan.plan_year, String(plan.plan_year)).all();
        const blockedWo = (lockedWos || []).find((w) => removedMonths.includes(Number(w.planned_month)));
        if (blockedWo) {
          return c.json({
            error: `ไม่สามารถยกเลิกหรือถอดรอบเดือน ${blockedWo.planned_month} ออกจากแผนได้ เนื่องจากมีใบสั่งงาน ${blockedWo.wo_code} อยู่ในสถานะ ${blockedWo.status}`
          }, 409);
        }
      }
    }

    const itemId = existingItem ? existingItem.id : crypto.randomUUID();
    const auditDetails = {
      plan_id: planId,
      item_id: itemId,
      asset_id: assetId,
      asset_code: asset.asset_code,
      is_group: asset.is_group,
      provider_name: providerName,
      frequency_label: frequencyLabel,
      planned_months: plannedMonths,
      due_dates: dueDates,
      responsible_dept: responsibleDept,
      responsible_label: responsibleLabel,
      remarks,
      mpe,
      acceptance_criteria: acceptanceCriteria,
      calibration_points: calibrationPoints
    };

    let initialCycleIds = [];
    if (Array.isArray(body.initial_cycle_ids)) {
      initialCycleIds = body.initial_cycle_ids;
    } else if (Array.isArray(body.cycles)) {
      initialCycleIds = body.cycles.map((c) => c.initial_cycle_id || c.cycle_id || null);
    } else if (existingItem && existingItem.initial_cycle_ids) {
      try {
        const prevIds = JSON.parse(existingItem.initial_cycle_ids || '[]');
        let prevMonths = [];
        try { prevMonths = JSON.parse(existingItem.planned_months || '[]'); } catch { prevMonths = []; }

        // Also fetch prior revision cycles for this asset in the same year & department in case a month was unchecked and re-checked
        const { results: priorCycles } = await db.prepare(`
          SELECT c.planned_month, COALESCE(c.initial_cycle_id, c.id) AS lineage_id
          FROM vcc_plan_cycles c
          JOIN vcc_annual_plans p ON p.id = c.plan_id
          WHERE p.plan_year = ? AND p.department = ? AND c.asset_id = ?
          ORDER BY p.revision DESC, c.cycle_seq ASC
        `).bind(plan.plan_year, plan.department, assetId).all();

        const alignedIds = [];
        const usedIndices = new Set();
        const usedLineageIds = new Set();
        for (const m of plannedMonths) {
          const idx = prevMonths.findIndex((pm, pidx) => pm === m && !usedIndices.has(pidx));
          if (idx !== -1 && prevIds[idx]) {
            usedIndices.add(idx);
            usedLineageIds.add(prevIds[idx]);
            alignedIds.push(prevIds[idx]);
          } else {
            const priorMatch = (priorCycles || []).find(
              (pc) => Number(pc.planned_month) === Number(m) && pc.lineage_id && !usedLineageIds.has(pc.lineage_id)
            );
            if (priorMatch) {
              usedLineageIds.add(priorMatch.lineage_id);
              alignedIds.push(priorMatch.lineage_id);
            } else {
              alignedIds.push(null);
            }
          }
        }
        initialCycleIds = alignedIds;
      } catch {
        initialCycleIds = [];
      }
    }

    if (existingItem) {
      await db.batch([
        db.prepare(`
          UPDATE vcc_annual_plan_items
          SET provider_name = ?, frequency_label = ?, planned_months = ?, due_dates = ?,
              responsible_dept = ?, responsible_label = ?, remarks = ?, sort_order = ?,
              initial_cycle_ids = ?, mpe = ?, acceptance_criteria = ?, calibration_points = ?,
              updated_at = ${NOW}, updated_by = ?
          WHERE id = ?
        `).bind(
          providerName,
          frequencyLabel,
          JSON.stringify(plannedMonths),
          JSON.stringify(dueDates),
          responsibleDept,
          responsibleLabel,
          remarks,
          sortOrder,
          JSON.stringify(initialCycleIds),
          mpe ?? '',
          acceptanceCriteria ?? '',
          calibrationPoints ?? '',
          user.id,
          itemId
        ),
        db.prepare(`UPDATE vcc_annual_plans SET updated_at = ${NOW}, updated_by = ? WHERE id = ?`).bind(user.id, planId),
        audit(db, user.id, 'VCC_PLAN_ITEM_SAVED', auditDetails)
      ]);
    } else {
      await db.batch([
        db.prepare(`
          INSERT INTO vcc_annual_plan_items (
            id, plan_id, asset_id, provider_name, frequency_label, planned_months, due_dates,
            responsible_dept, responsible_label, remarks, sort_order, initial_cycle_ids,
            mpe, acceptance_criteria, calibration_points, created_by, updated_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          itemId,
          planId,
          assetId,
          providerName,
          frequencyLabel,
          JSON.stringify(plannedMonths),
          JSON.stringify(dueDates),
          responsibleDept,
          responsibleLabel,
          remarks,
          sortOrder,
          JSON.stringify(initialCycleIds),
          mpe ?? '',
          acceptanceCriteria ?? '',
          calibrationPoints ?? '',
          user.id,
          user.id
        ),
        db.prepare(`UPDATE vcc_annual_plans SET updated_at = ${NOW}, updated_by = ? WHERE id = ?`).bind(user.id, planId),
        audit(db, user.id, 'VCC_PLAN_ITEM_SAVED', auditDetails)
      ]);
    }

    const items = await fetchPlanItems(db, planId, plan);
    const saved = items.find((i) => i.id === itemId || i.asset_id === assetId);
    return c.json({ item: saved, items }, existingItem ? 200 : 201);
  });

  const handleRemoveItem = async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const planId = c.req.param('id');
    const itemId = c.req.param('itemId');

    const plan = await fetchPlan(db, planId);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    if (!isUserAuthorizedForPlanDept(user, plan.department)) {
      return c.json({ error: 'เฉพาะผู้ใช้งานที่สังกัดแผนกของแผน หรือ DCC/QMR เท่านั้นที่สามารถลบรายการในแผนได้' }, 403);
    }
    if (plan.status !== 'DRAFT' && plan.status !== 'REJECTED') {
      return c.json({ error: 'ลบรายการในแผนได้เฉพาะสถานะร่าง (DRAFT) หรือส่งกลับแก้ไข (REJECTED) เท่านั้น' }, 409);
    }

    const existingItem = await db.prepare(`
      SELECT i.*, a.asset_code, a.name AS asset_name
      FROM vcc_annual_plan_items i
      JOIN vcc_assets a ON a.id = i.asset_id
      WHERE i.id = ? AND i.plan_id = ?
    `).bind(itemId, planId).first();
    if (!existingItem) {
      return c.json({
        error: String(itemId).startsWith('virtual-')
          ? 'รายการนี้ยังไม่ได้บันทึกเข้าแผน (เครื่องมืออยู่ในทะเบียนอยู่แล้ว) จึงไม่มีรายการให้นำออก'
          : 'ไม่พบรายการเครื่องมือในแผนนี้'
      }, 404);
    }

    // Guard: Prevent deleting an instrument item from the plan if it has a CLOSED or IN_PROGRESS work order in this plan year
    const lockedWoOnRemove = await db.prepare(`
      SELECT wo_code, status, planned_month
      FROM vcc_work_orders
      WHERE asset_id = ?
        AND (plan_year = ? OR substr(due_date, 1, 4) = ?)
        AND status IN ('CLOSED', 'IN_PROGRESS')
      LIMIT 1
    `).bind(existingItem.asset_id, plan.plan_year, String(plan.plan_year)).first();

    if (lockedWoOnRemove) {
      return c.json({
        error: `ไม่สามารถลบรายการเครื่องมือ ${existingItem.asset_code} ออกจากแผนได้ เนื่องจากมีใบสั่งงาน ${lockedWoOnRemove.wo_code} อยู่ในสถานะ ${lockedWoOnRemove.status}`
      }, 409);
    }

    await db.batch([
      db.prepare('DELETE FROM vcc_plan_cycles WHERE plan_item_id = ? AND plan_id = ?').bind(itemId, planId),
      db.prepare('DELETE FROM vcc_annual_plan_items WHERE id = ? AND plan_id = ?').bind(itemId, planId),
      db.prepare(`UPDATE vcc_annual_plans SET updated_at = ${NOW}, updated_by = ? WHERE id = ?`).bind(user.id, planId),
      audit(db, user.id, 'VCC_PLAN_ITEM_REMOVED', {
        plan_id: planId,
        item_id: itemId,
        asset_id: existingItem.asset_id,
        asset_code: existingItem.asset_code,
        asset_name: existingItem.asset_name
      })
    ]);

    return c.json({ items: await fetchPlanItems(db, planId, plan) });
  };

  app.delete('/api/vcc/plans/:id/items/:itemId', requireAuth, requireVccAccess, handleRemoveItem);
  app.post('/api/vcc/plans/:id/items/:itemId/remove', requireAuth, requireVccAccess, handleRemoveItem);

  // Convert a legacy Logical Group item in a DRAFT or REJECTED plan into flat individual instruments (atomic, never auto-inheriting months)
  app.post('/api/vcc/plans/:id/items/:itemId/convert-group', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const planId = c.req.param('id');
    const itemId = c.req.param('itemId');

    const plan = await fetchPlan(db, planId);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    if (!isUserAuthorizedForPlanDept(user, plan.department)) {
      return c.json({ error: 'เฉพาะผู้ใช้งานที่สังกัดแผนกของแผน หรือ DCC/QMR เท่านั้นที่สามารถปรับรายการในแผนได้' }, 403);
    }
    if (plan.status !== 'DRAFT' && plan.status !== 'REJECTED') {
      return c.json({ error: 'ปรับรายการกลุ่มเดิมได้เฉพาะแผนในสถานะร่าง (DRAFT) หรือส่งกลับแก้ไข (REJECTED) เท่านั้น ห้ามแก้แผนที่อนุมัติแล้ว' }, 409);
    }

    const groupItem = await db.prepare(`
      SELECT i.*, a.asset_code, a.name AS asset_name, a.is_group, a.group_nature
      FROM vcc_annual_plan_items i
      JOIN vcc_assets a ON a.id = i.asset_id
      WHERE i.id = ? AND i.plan_id = ?
    `).bind(itemId, planId).first();
    if (!groupItem) return c.json({ error: 'ไม่พบรายการกลุ่มเดิมในแผนนี้' }, 404);
    if (Number(groupItem.is_group) !== 1 || groupItem.group_nature === 'COMPOSITE_SET') {
      return c.json({ error: 'รายการที่ระบุไม่ใช่กลุ่มเครื่องมือเดิม (Logical Group)' }, 400);
    }

    const body = await c.req.json().catch(() => ({}));
    const rawSelections = Array.isArray(body.selections) ? body.selections : [];
    const confirmRemoveEmpty = body.confirm_remove_empty === true;

    if (rawSelections.length === 0 && !confirmRemoveEmpty) {
      return c.json({ error: 'กรุณาเลือกเครื่องมือวัดรายตัวอย่างน้อย 1 รายการ หรือยืนยันการลบรายการกลุ่มเดิมออก' }, 400);
    }

    const seenAssetIds = new Set();
    const validatedSelections = [];

    for (const sel of rawSelections) {
      const targetAssetId = clean(sel?.asset_id, 100);
      if (!targetAssetId) {
        return c.json({ error: 'รหัสเครื่องมือในรายการที่เลือกไม่ถูกต้อง' }, 400);
      }
      if (seenAssetIds.has(targetAssetId)) {
        return c.json({ error: 'พบการเลือกเครื่องมือซ้ำกันในรายการแปลงข้อมูล' }, 400);
      }
      seenAssetIds.add(targetAssetId);

      const targetAsset = await db.prepare('SELECT * FROM vcc_assets WHERE id = ?').bind(targetAssetId).first();
      if (!targetAsset) {
        return c.json({ error: `ไม่พบเครื่องมือรหัส ${targetAssetId} ในทะเบียนเครื่องมือ` }, 404);
      }
      if (Number(targetAsset.is_group) === 1 && targetAsset.group_nature !== 'COMPOSITE_SET') {
        return c.json({ error: `ไม่สามารถเลือกกลุ่มเครื่องมือแม่ (${targetAsset.asset_code}) แทนเครื่องมือรายตัวได้` }, 400);
      }
      if (targetAsset.status !== 'ACTIVE') {
        return c.json({ error: `เครื่องมือ ${targetAsset.asset_code} ไม่ได้อยู่ในสถานะใช้งานปกติ (ACTIVE)` }, 400);
      }

      const plannedMonths = parsePlannedMonths(sel.planned_months);
      const remarks = cleanOpt(sel.remarks, 500);
      const providerName = clean(sel.provider_name ?? groupItem.provider_name ?? 'ทวนสอบภายใน', 150);
      const frequencyLabel = clean(sel.frequency_label ?? groupItem.frequency_label ?? 'รายปี', 100);
      const responsibleDept = clean(sel.responsible_dept ?? targetAsset.department ?? plan.department, 20)?.toUpperCase();
      const rawResponsibleLabel = cleanOpt(sel.responsible_label ?? sel.responsible_person ?? groupItem.responsible_label ?? '', 150);
      const responsibleLabel = rawResponsibleLabel === null ? null : (rawResponsibleLabel || 'Supervisor');

      if (plannedMonths === null) {
        return c.json({ error: `เดือนที่วางแผนของเครื่องมือ ${targetAsset.asset_code} ไม่ถูกต้อง` }, 400);
      }
      if (plannedMonths.length === 0 && !remarks) {
        return c.json({ error: `กรุณากำหนดเดือนทวนสอบด้วยตนเอง หรือระบุเหตุผลที่ไม่วางแผนของเครื่องมือ ${targetAsset.asset_code}` }, 400);
      }
      if (!providerName || !frequencyLabel || !responsibleDept || remarks === null || responsibleLabel === null) {
        return c.json({ error: `ข้อมูลรายละเอียดแผนของเครื่องมือ ${targetAsset.asset_code} ไม่ครบถ้วนหรือยาวเกินกำหนด` }, 400);
      }

      const existingTargetItem = await db.prepare(
        'SELECT id, sort_order FROM vcc_annual_plan_items WHERE plan_id = ? AND asset_id = ?'
      ).bind(planId, targetAssetId).first();

      validatedSelections.push({
        existingId: existingTargetItem?.id || null,
        itemId: existingTargetItem?.id || crypto.randomUUID(),
        sortOrder: existingTargetItem?.sort_order ?? groupItem.sort_order ?? 0,
        asset: targetAsset,
        plannedMonths,
        dueDates: computeDueDates(plan.plan_year, plannedMonths, plan.due_date_rule),
        remarks,
        providerName,
        frequencyLabel,
        responsibleDept,
        responsibleLabel
      });
    }

    const stmts = [];
    for (const entry of validatedSelections) {
      if (entry.existingId) {
        stmts.push(
          db.prepare(`
            UPDATE vcc_annual_plan_items
            SET provider_name = ?, frequency_label = ?, planned_months = ?, due_dates = ?,
                responsible_dept = ?, responsible_label = ?, remarks = ?, updated_at = ${NOW}, updated_by = ?
            WHERE id = ?
          `).bind(
            entry.providerName,
            entry.frequencyLabel,
            JSON.stringify(entry.plannedMonths),
            JSON.stringify(entry.dueDates),
            entry.responsibleDept,
            entry.responsibleLabel,
            entry.remarks,
            user.id,
            entry.itemId
          )
        );
      } else {
        stmts.push(
          db.prepare(`
            INSERT INTO vcc_annual_plan_items (
              id, plan_id, asset_id, provider_name, frequency_label, planned_months, due_dates,
              responsible_dept, responsible_label, remarks, sort_order, created_by, updated_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            entry.itemId,
            planId,
            entry.asset.id,
            entry.providerName,
            entry.frequencyLabel,
            JSON.stringify(entry.plannedMonths),
            JSON.stringify(entry.dueDates),
            entry.responsibleDept,
            entry.responsibleLabel,
            entry.remarks,
            entry.sortOrder,
            user.id,
            user.id
          )
        );
      }
    }

    stmts.push(
      db.prepare('DELETE FROM vcc_annual_plan_items WHERE id = ? AND plan_id = ?').bind(itemId, planId),
      db.prepare(`UPDATE vcc_annual_plans SET updated_at = ${NOW}, updated_by = ? WHERE id = ?`).bind(user.id, planId),
      audit(db, user.id, 'VCC_PLAN_GROUP_CONVERTED', {
        plan_id: planId,
        removed_group_item_id: itemId,
        removed_group_asset_id: groupItem.asset_id,
        removed_group_asset_code: groupItem.asset_code,
        converted_items: validatedSelections.map((s) => ({
          item_id: s.itemId,
          asset_id: s.asset.id,
          asset_code: s.asset.asset_code,
          planned_months: s.plannedMonths,
          remarks: s.remarks
        }))
      })
    );

    await db.batch(stmts);
    return c.json({ items: await fetchPlanItems(db, planId, plan) });
  });

  // Validate whether a plan item can be used to create a Work Order (Group assets must be split into child assets first)
  app.post('/api/vcc/plans/:id/items/:itemId/validate-work-order', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const planId = c.req.param('id');
    const itemId = c.req.param('itemId');
    const body = await c.req.json().catch(() => ({}));

    const plan = await fetchPlan(db, planId);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    if (!canReadVccDepartment(c.get('user'), plan.department)) return c.json(VCC_DEPT_FORBIDDEN, 403);

    const items = await fetchPlanItems(db, planId);
    const item = items.find((i) => i.id === itemId);
    if (!item) return c.json({ error: 'ไม่พบรายการในแผนประจำปี' }, 404);

    if (item.is_group === 1 && item.group_nature !== 'COMPOSITE_SET') {
      const childAssetId = clean(body.child_asset_id, 100);
      if (!childAssetId) {
        return c.json({
          error: 'เครื่องมือแบบกลุ่มต้องแยกรหัสเครื่องมือรายตัวก่อนสร้างใบสั่งงาน',
          requires_child_selection: true
        }, 400);
      }
      const child = await db.prepare('SELECT * FROM vcc_assets WHERE id = ? AND parent_id = ?')
        .bind(childAssetId, item.asset_id)
        .first();
      if (!child) {
        return c.json({ error: 'ไม่พบเครื่องมือลูกที่สังกัดกลุ่มนี้' }, 400);
      }
      if (child.status !== 'ACTIVE') {
        return c.json({ error: 'เครื่องมือลูกที่เลือกไม่ได้อยู่ในสถานะใช้งานปกติ (ACTIVE)' }, 400);
      }
      return c.json({
        ready: true,
        target_asset: child,
        due_dates: item.due_dates
      });
    }

    if (item.asset_status !== 'ACTIVE') {
      return c.json({ error: 'เครื่องมือนี้ไม่ได้อยู่ในสถานะใช้งานปกติ (ACTIVE)' }, 400);
    }

    return c.json({
      ready: true,
      target_asset: {
        id: item.asset_id,
        asset_code: item.asset_code,
        name: item.asset_name,
        status: item.asset_status
      },
      due_dates: item.due_dates
    });
  });

  // Submit plan for review (DRAFT or REJECTED -> PENDING_REVIEW)
  app.post('/api/vcc/plans/:id/submit', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const id = c.req.param('id');

    const plan = await fetchPlan(db, id);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    if (plan.status !== 'DRAFT' && plan.status !== 'REJECTED') {
      return c.json({ error: 'ส่งทบทวนได้เฉพาะแผนที่อยู่ในสถานะร่าง (DRAFT) หรือส่งกลับแก้ไข (REJECTED) เท่านั้น' }, 409);
    }

    const planSettings = await loadPlanSettings(db);
    const thresholds = await getThresholds(db, planSettings.approval_doc_type);
    if (!isUserAuthorizedForPlanDept(user, plan.department)) {
      return c.json({ error: 'เฉพาะผู้ใช้งานที่สังกัดแผนกเจ้าของแผน หรือ DCC/QMR เท่านั้นที่สามารถส่งแผนได้' }, 403);
    }
    if (user.approval_level < thresholds.min_requester_level) {
      return c.json({ error: `ผู้จัดทำแผนต้องมีระดับอนุมัติ L${thresholds.min_requester_level} ขึ้นไป` }, 403);
    }

    const items = await fetchPlanItems(db, id, plan);
    if (items.length === 0) {
      return c.json({ error: 'กรุณาเพิ่มรายการเครื่องมือในแผนอย่างน้อย 1 รายการก่อนส่งขออนุมัติ' }, 400);
    }

    // Submission gate 1: Block submission if any legacy Logical Group items remain unresolved in DRAFT/REJECTED plan
    const groupItems = items.filter((i) => Number(i.is_group) === 1 && i.group_nature !== 'COMPOSITE_SET');
    if (groupItems.length > 0) {
      const groupCodes = groupItems.map((i) => i.asset_code).join(', ');
      return c.json({
        error: `พบรายการกลุ่มเครื่องมือเดิม (${groupCodes}) ค้างอยู่ในแผน กรุณาปรับเป็นเครื่องมือรายตัวก่อนส่งทบทวนแผน`,
        unresolved_group_items: groupItems.map((i) => ({ id: i.id, asset_id: i.asset_id, asset_code: i.asset_code, asset_name: i.asset_name }))
      }, 400);
    }

    const body = await c.req.json().catch(() => ({}));
    const deptProfile = await getDocumentProfileForDept(db, plan.department);
    const assignedRevId = plan.assigned_reviewer_id || deptProfile?.assigned_reviewer_id || cleanOpt(body.reviewer_id || body.reviewerId, 100);
    const assignedAppId = plan.assigned_approver_id || deptProfile?.assigned_approver_id || cleanOpt(body.approver_id || body.approverId, 100);

    // Segregation of Duties check (Maker-Checker & Distinct Signatories)
    if (assignedRevId && assignedRevId === user.id) {
      return c.json({ error: 'ผู้จัดทำไม่สามารถเป็นผู้ทบทวนแผนของตนเองได้ (Segregation of Duties)' }, 422);
    }
    if (assignedAppId && assignedAppId === user.id) {
      return c.json({ error: 'ผู้จัดทำไม่สามารถเป็นผู้อนุมัติแผนของตนเองได้ (Segregation of Duties)' }, 422);
    }
    if (assignedRevId && assignedAppId && assignedRevId === assignedAppId) {
      return c.json({ error: 'ผู้ทบทวนและผู้อนุมัติต้องไม่เป็นบุคคลเดียวกัน (Segregation of Duties)' }, 422);
    }

    // Submission gate 2: Every independent Calibratable Unit must have planned months or an unplanned justification
    const calibratableUnits = items.filter((i) => Number(i.is_group) === 0 || i.group_nature === 'COMPOSITE_SET');
    const unplannedWithoutJustification = [];

    for (const item of calibratableUnits) {
      const hasPlan = Array.isArray(item.planned_months) && item.planned_months.length > 0;
      const hasRemarks = Boolean(item.remarks && item.remarks.trim());
      if (!hasPlan && !hasRemarks) {
        unplannedWithoutJustification.push(item);
      }
    }

    if (unplannedWithoutJustification.length > 0) {
      const codes = unplannedWithoutJustification.map((i) => i.asset_code).join(', ');
      return c.json({
        error: `กรุณาวางแผนเดือนทวนสอบหรือระบุเหตุผลที่ไม่วางแผนสำหรับเครื่องมือ (${codes}) ก่อนส่งทบทวน`,
        unplanned_items: unplannedWithoutJustification.map((i) => ({ id: i.id, asset_code: i.asset_code, asset_name: i.asset_name }))
      }, 400);
    }

    // Submission gate 3: Plan Revisions must have 0 unresolved conflicts
    if (plan.parent_plan_id) {
      const parentPlan = await fetchPlan(db, plan.parent_plan_id);
      if (parentPlan) {
        const diff = await computePlanDiff(db, plan, parentPlan);
        if (diff.unresolved_conflicts && diff.unresolved_conflicts.length > 0) {
          return c.json({
            error: 'ไม่สามารถส่งแผนได้เนื่องจากมีรอบสอบเทียบที่ขัดแย้งหรือคลุมเครือ (Unresolved Conflicts) กรุณาระบุการจับคู่รอบให้ชัดเจนก่อนส่งแผน',
            conflicts: diff.unresolved_conflicts,
            diff_summary: diff.summary
          }, 409);
        }
        if (!diff.summary.invariants_satisfied || !diff.summary.can_reconcile) {
          return c.json({
            error: 'ไม่สามารถส่งแผนได้เนื่องจากผลการวิเคราะห์ความแตกต่างของแผนไม่ผ่านเงื่อนไขความถูกต้อง (Invariants Check Failed)',
            diff_summary: diff.summary
          }, 409);
        }
      }
    }

    // Submission gate 4: Signatory Assignment & SoD Check
    if (!assignedRevId || !assignedAppId) return c.json({ error: 'กรุณากำหนดผู้ทบทวนและผู้อนุมัติ' }, 422);
    const proposed = { ...plan, prepared_by: plan.prepared_by || user.id, assigned_reviewer_id: assignedRevId, assigned_approver_id: assignedAppId };
    const decide = await getPlanDecisionCheck(db);
    for (const [personId, review] of [[assignedRevId,true],[assignedAppId,false]]) {
      const person = await db.prepare('SELECT * FROM users WHERE id=?').bind(personId).first();
      const error = decide(person, proposed, review);
      if (error) return c.json({ error }, 422);
    }

    // Freeze scope: persist any virtual items into vcc_annual_plan_items
    const batchStatements = [];
    for (const item of items) {
      if (item.is_persisted === 0 || String(item.id).startsWith('virtual-')) {
        const newId = crypto.randomUUID();
        const dueDates = computeDueDates(plan.plan_year, item.planned_months || [], plan.due_date_rule);
        batchStatements.push(
          db.prepare(`
            INSERT INTO vcc_annual_plan_items (
              id, plan_id, asset_id, provider_name, frequency_label, planned_months, due_dates,
              responsible_dept, responsible_label, remarks, sort_order, created_by, updated_by
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            newId,
            id,
            item.asset_id,
            item.provider_name || 'ทวนสอบภายใน',
            item.frequency_label || 'รายปี',
            JSON.stringify(item.planned_months || []),
            JSON.stringify(dueDates),
            item.responsible_dept || plan.department,
            item.responsible_label || '',
            item.remarks || '',
            item.sort_order ?? 0,
            user.id,
            user.id
          )
        );
      }
    }

    batchStatements.push(
      db.prepare(`
        UPDATE vcc_annual_plans
        SET status = 'PENDING_REVIEW',
            prepared_by = ?,
            prepared_at = ${NOW},
            assigned_reviewer_id = ?,
            assigned_approver_id = ?,
            reviewed_by = NULL,
            reviewed_at = NULL,
            review_comment = NULL,
            approved_by = NULL,
            approved_at = NULL,
            approval_comment = NULL,
            rejected_by = NULL,
            rejected_at = NULL,
            rejected_reason = NULL,
            updated_at = ${NOW},
            updated_by = ?
        WHERE id = ?
      `).bind(user.id, assignedRevId || null, assignedAppId || null, user.id, id),
      audit(db, user.id, 'VCC_PLAN_SUBMITTED', {
        plan_id: id,
        plan_year: plan.plan_year,
        department: plan.department,
        revision: plan.revision,
        item_count: items.length,
        assigned_reviewer_id: assignedRevId || null,
        assigned_approver_id: assignedAppId || null,
        task_reference: `api-vcc-plan-${id}-review`,
        is_resubmission: plan.status === 'REJECTED',
        before: { status: plan.status },
        after: { status: 'PENDING_REVIEW' }
      })
    );

    await db.batch(batchStatements);

    return c.json({ plan: await fetchPlan(db, id) });
  });

  // Review plan (PENDING_REVIEW -> PENDING_APPROVAL) using existing approval_matrix thresholds
  app.post('/api/vcc/plans/:id/review', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const comment = cleanOpt(body.comment, 500) || '';

    const plan = await fetchPlan(db, id);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    if (plan.status !== 'PENDING_REVIEW') {
      return c.json({ error: 'แผนนี้ไม่อยู่ในสถานะรอทบทวน (PENDING_REVIEW)' }, 409);
    }

    // Segregation of Duties: Reviewer cannot be the preparer
    if (user.id === plan.prepared_by) {
      return c.json({ error: 'ผู้จัดทำไม่สามารถทบทวนแผนของตนเองได้ (Segregation of Duties)' }, 403);
    }

    const thresholds = await vccProfileThresholds(db, await planPolicy(db, plan) || {});
    const decisionError = (await getPlanDecisionCheck(db))(user, plan, true);
    if (decisionError) return c.json({ error: decisionError }, 403);

    // Review gate: Plan Revisions must have 0 unresolved conflicts
    if (plan.parent_plan_id) {
      const parentPlan = await fetchPlan(db, plan.parent_plan_id);
      if (parentPlan) {
        const diff = await computePlanDiff(db, plan, parentPlan);
        if (diff.unresolved_conflicts && diff.unresolved_conflicts.length > 0) {
          return c.json({
            error: 'ไม่สามารถทบทวนแผนได้เนื่องจากมีรอบสอบเทียบที่ขัดแย้งหรือคลุมเครือ (Unresolved Conflicts) กรุณาระบุการจับคู่รอบให้ชัดเจนก่อนทบทวนแผน',
            conflicts: diff.unresolved_conflicts,
            diff_summary: diff.summary
          }, 409);
        }
        if (!diff.summary.invariants_satisfied || !diff.summary.can_reconcile) {
          return c.json({
            error: 'ไม่สามารถทบทวนแผนได้เนื่องจากผลการวิเคราะห์ความแตกต่างของแผนไม่ผ่านเงื่อนไขความถูกต้อง (Invariants Check Failed)',
            diff_summary: diff.summary
          }, 409);
        }
      }
    }

    const batchRes = await db.batch([
      db.prepare(`
        UPDATE vcc_annual_plans
        SET status = 'PENDING_APPROVAL',
            reviewed_by = ?,
            reviewed_at = ${NOW},
            review_comment = ?,
            updated_at = ${NOW},
            updated_by = ?
        WHERE id = ? AND status = 'PENDING_REVIEW'
      `).bind(user.id, comment, user.id, id),
      audit(db, user.id, 'VCC_PLAN_REVIEWED', {
        plan_id: id,
        plan_year: plan.plan_year,
        department: plan.department,
        revision: plan.revision,
        comment,
        required_reviewer_level: thresholds.required_reviewer_level,
        task_reference: `api-vcc-plan-${id}-review`,
        next_task_reference: `api-vcc-plan-${id}-approve`,
        before: { status: 'PENDING_REVIEW' },
        after: { status: 'PENDING_APPROVAL' }
      })
    ]);
    if (batchRes?.[0]?.meta?.changes === 0) {
      return c.json({ error: 'แผนนี้ถูกดำเนินการไปแล้ว กรุณารีเฟรชหน้าจอ' }, 409);
    }

    return c.json({ plan: await fetchPlan(db, id) });
  });

  // Approve plan (PENDING_APPROVAL -> APPROVED) using existing approval_matrix thresholds
  app.post('/api/vcc/plans/:id/approve', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const comment = cleanOpt(body.comment, 500) || '';

    const plan = await fetchPlan(db, id);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    if (plan.status !== 'PENDING_APPROVAL') {
      return c.json({ error: 'แผนนี้ไม่อยู่ในสถานะรออนุมัติ (PENDING_APPROVAL)' }, 409);
    }

    // Segregation of Duties: Approver cannot be preparer or reviewer
    if (user.id === plan.prepared_by) {
      return c.json({ error: 'ผู้จัดทำไม่สามารถอนุมัติแผนของตนเองได้ (Segregation of Duties)' }, 403);
    }
    if (user.id === plan.reviewed_by) {
      return c.json({ error: 'ผู้ทบทวนไม่สามารถอนุมัติแผนที่ตนทบทวนได้ (Segregation of Duties)' }, 403);
    }

    const thresholds = await vccProfileThresholds(db, await planPolicy(db, plan) || {});
    const decisionError = (await getPlanDecisionCheck(db))(user, plan, false);
    if (decisionError) return c.json({ error: decisionError }, 403);
    const appUser = await db.prepare('SELECT * FROM users WHERE id=?').bind(user.id).first();

    // Approval gate: Plan Revisions must have 0 unresolved conflicts
    if (plan.parent_plan_id) {
      const parentPlan = await fetchPlan(db, plan.parent_plan_id);
      if (parentPlan) {
        const diff = await computePlanDiff(db, plan, parentPlan);
        if (diff.unresolved_conflicts && diff.unresolved_conflicts.length > 0) {
          return c.json({
            error: 'ไม่สามารถอนุมัติแผนได้เนื่องจากมีรอบสอบเทียบที่ขัดแย้งหรือคลุมเครือ (Unresolved Conflicts) กรุณาระบุการจับคู่รอบให้ชัดเจนก่อนอนุมัติแผน',
            conflicts: diff.unresolved_conflicts,
            diff_summary: diff.summary
          }, 409);
        }
        if (!diff.summary.invariants_satisfied || !diff.summary.can_reconcile) {
          return c.json({
            error: 'ไม่สามารถอนุมัติแผนได้เนื่องจากผลการวิเคราะห์ความแตกต่างของแผนไม่ผ่านเงื่อนไขความถูกต้อง (Invariants Check Failed)',
            diff_summary: diff.summary
          }, 409);
        }
      }
    }

    // Prepare reconciliation statements
    const reconciliation = await buildWorkOrderReconciliationStatements(db, id, user.id);
    if (reconciliation.error) {
      return c.json({ error: reconciliation.error }, 409);
    }
    if (plan.parent_plan_id && reconciliation.ambiguous && reconciliation.ambiguous.length > 0) {
      return c.json({
        error: 'พบความไม่ชัดเจนในการจับคู่ใบสั่งงานกับรอบการสอบเทียบ (Ambiguous Cycle Identity) กรุณาตรวจสอบหรือคลี่คลายข้อขัดแย้งก่อนอนุมัติ',
        ambiguous: reconciliation.ambiguous
      }, 409);
    }

    // Step 5 Forward-Proofing: Fail-closed if R2 binding is not available
    if (!c.env.FILES) {
      return c.json({ error: 'ระบบไม่สามารถอนุมัติแผนได้เนื่องจากบริการ Cloudflare R2 Storage ไม่พร้อมใช้งาน (Fail-Closed: Missing FILES binding)' }, 503);
    }

    const attemptId = crypto.randomUUID();
    const docCode = plan.document_code || `VCC-PLAN-${plan.department || 'GEN'}`;
    const pdfKey = `vcc/plans/${plan.id}/${docCode}_${plan.plan_year}_Rev${plan.revision}_${attemptId}.pdf`;

    const items = await fetchPlanItems(db, id, plan);
    const planWithAttempt = { ...plan, approval_attempt_id: attemptId };
    const signatories = {
      preparer: await db.prepare('SELECT id, name, position FROM users WHERE id = ?').bind(plan.prepared_by).first(),
      reviewer: await db.prepare('SELECT id, name, position FROM users WHERE id = ?').bind(plan.reviewed_by).first(),
      approver: appUser
    };

    let pdfBytes;
    try {
      pdfBytes = await generatePlanPdfBuffer(planWithAttempt, items, signatories);
    } catch (genErr) {
      console.error('PDF generation error:', genErr);
      return c.json({ error: `การสร้างไฟล์ PDF เอกสารควบคุมล้มเหลว: ${genErr.message}` }, 500);
    }

    // Step 2 in Final Spec: Pre-commit upload to Cloudflare R2
    try {
      await c.env.FILES.put(pdfKey, pdfBytes, {
        customMetadata: {
          plan_id: plan.id,
          department: plan.department,
          plan_year: String(plan.plan_year),
          revision: String(plan.revision),
          approval_attempt_id: attemptId,
          approver_id: user.id
        },
        httpMetadata: {
          contentType: 'application/pdf'
        }
      });
    } catch (r2PutErr) {
      console.error('R2 PUT error:', r2PutErr);
      return c.json({ error: `การอัปโหลดไฟล์ PDF ไปยัง Cloudflare R2 ล้มเหลว: ${r2PutErr.message}` }, 500);
    }

    // Step 3 in Final Spec: Direct HEAD verification on R2
    try {
      const headObj = await c.env.FILES.head(pdfKey);
      if (!headObj || Number(headObj.size || 0) === 0) {
        return c.json({ error: 'การตรวจสอบไฟล์เอกสารควบคุมบน Cloudflare R2 ล้มเหลว (HEAD Verification Failed)' }, 500);
      }
    } catch (r2HeadErr) {
      console.error('R2 HEAD error:', r2HeadErr);
      return c.json({ error: `การตรวจสอบไฟล์เอกสารควบคุมบน Cloudflare R2 ล้มเหลว: ${r2HeadErr.message}` }, 500);
    }

    // Step 4 in Final Spec: Single Atomic Batch in D1 (Gate + Reconciliation + Audit)
    const allStatements = [
      db.prepare(`
        UPDATE vcc_annual_plans
        SET effective_status = 'SUPERSEDED',
            is_current = 0,
            superseded_at = ${NOW},
            superseded_by = ?
        WHERE plan_year = ? AND department = ? AND id != ?
      `).bind(user.id, plan.plan_year, plan.department, id),
      db.prepare(`
        UPDATE vcc_annual_plans
        SET status = 'APPROVED',
            effective_status = 'CURRENT',
            is_current = 1,
            approved_by = ?,
            approved_at = ${NOW},
            approval_comment = ?,
            approval_attempt_id = ?,
            pdf_file_key = ?,
            effective_date = COALESCE(form_issue_date, date('now')),
            updated_at = ${NOW},
            updated_by = ?
        WHERE id = ? AND status = 'PENDING_APPROVAL'
      `).bind(user.id, comment, attemptId, pdfKey, user.id, id),
      ...reconciliation.batchStatements,
      audit(db, user.id, 'VCC_PLAN_APPROVED', {
        plan_id: id,
        plan_year: plan.plan_year,
        department: plan.department,
        revision: plan.revision,
        comment,
        approval_attempt_id: attemptId,
        pdf_file_key: pdfKey,
        work_orders_generated: reconciliation.generated_count,
        required_approver_level: thresholds.required_approver_level,
        task_reference: `api-vcc-plan-${id}-approve`,
        before: { status: 'PENDING_APPROVAL' },
        after: { status: 'APPROVED' }
      })
    ];

    let batchRes;
    try {
      batchRes = await db.batch(allStatements);
    } catch (d1Err) {
      console.error('D1 batch commit failed:', d1Err);
      // WORM No-Delete Compliance: Keep PDF, write Uncommitted Orphan Tombstone record
      const tombstoneKey = `vcc/audit-orphans/${plan.id}/${attemptId}_uncommitted.json`;
      try {
        await c.env.FILES.put(tombstoneKey, JSON.stringify({
          plan_id: plan.id,
          attempt_id: attemptId,
          pdf_file_key: pdfKey,
          attempted_at: new Date().toISOString(),
          actor_id: user.id,
          reason: d1Err.message || 'D1_BATCH_ROLLBACK'
        }, null, 2), {
          customMetadata: {
            type: 'UNCOMMITTED_ORPHAN_TOMBSTONE',
            plan_id: plan.id,
            attempt_id: attemptId
          }
        });
      } catch (tombErr) {
        console.error('Failed to write orphan tombstone:', tombErr);
      }
      return c.json({ error: 'การบันทึกสถานะอนุมัติในฐานข้อมูลล้มเหลว (D1 Batch Rollback)' }, 409);
    }

    if (batchRes?.[1]?.meta?.changes === 0) {
      // Zero rows affected: concurrent approval won the race
      const tombstoneKey = `vcc/audit-orphans/${plan.id}/${attemptId}_uncommitted.json`;
      try {
        await c.env.FILES.put(tombstoneKey, JSON.stringify({
          plan_id: plan.id,
          attempt_id: attemptId,
          pdf_file_key: pdfKey,
          attempted_at: new Date().toISOString(),
          actor_id: user.id,
          reason: 'CONCURRENT_RACE_OR_ZERO_CHANGES'
        }, null, 2), {
          customMetadata: {
            type: 'UNCOMMITTED_ORPHAN_TOMBSTONE',
            plan_id: plan.id,
            attempt_id: attemptId
          }
        });
      } catch (tombErr) {
        console.error('Failed to write orphan tombstone:', tombErr);
      }
      return c.json({ error: 'แผนนี้ถูกดำเนินการไปแล้ว กรุณารีเฟรชหน้าจอ (Concurrent Approval Race)' }, 409);
    }

    const { batchStatements: _bs, ...reconciliationResult } = reconciliation;
    return c.json({
      plan: await fetchPlan(db, id),
      work_orders_generation: reconciliationResult
    });
  });

  // Download/View Approved Official PDF from R2
  app.get('/api/vcc/plans/:id/pdf', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const id = c.req.param('id');
    const plan = await fetchPlan(db, id);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    const isAssigned = Boolean((plan.assigned_reviewer_id && plan.assigned_reviewer_id === user.id) ||
      (plan.assigned_approver_id && plan.assigned_approver_id === user.id));
    if (!canReadVccDepartment(user, plan.department) && !isAssigned) {
      return c.json(VCC_DEPT_FORBIDDEN, 403);
    }
    if (plan.status !== 'APPROVED' || !plan.pdf_file_key) {
      return c.json({ error: 'ยังไม่มีไฟล์เอกสาร PDF ที่ได้รับการอนุมัติอย่างเป็นทางการสำหรับแผนนี้' }, 404);
    }
    if (!c.env.FILES) {
      return c.json({ error: 'บริการ Cloudflare R2 ไม่พร้อมใช้งาน' }, 503);
    }

    const obj = await c.env.FILES.get(plan.pdf_file_key);
    if (!obj) {
      return c.json({ error: 'ไม่พบไฟล์เอกสาร PDF บน Cloudflare R2' }, 404);
    }

    const headers = new Headers();
    headers.set('Content-Type', obj.httpMetadata?.contentType || 'application/pdf');
    if (obj.httpEtag) headers.set('ETag', obj.httpEtag);
    const fileName = `${plan.document_code || `VCC-PLAN-${plan.department || 'GEN'}`}_${plan.plan_year}_Rev${plan.revision}_Approved.pdf`;
    headers.set('Content-Disposition', `inline; filename="${fileName}"`);
    // Controlled record: every view is logged and no copy stays in a shared or browser cache.
    headers.set('Cache-Control', 'private, no-store');
    await audit(db, user.id, 'VCC_PLAN_PDF_VIEWED', { plan_id: plan.id, document_code: plan.document_code, revision: plan.revision, file_key: plan.pdf_file_key }).run();

    return new Response(obj.body, { headers });
  });

  // Storage Reconciliation & Orphan Audit: Compare R2 objects against D1 plans table
  app.get('/api/vcc/admin/reconcile-storage', requireAuth, requireDccOnly, async (c) => {
    const db = c.env.DB;
    if (!c.env.FILES) {
      return c.json({ error: 'บริการ Cloudflare R2 ไม่พร้อมใช้งาน' }, 503);
    }

    const listRes = await c.env.FILES.list({ prefix: 'vcc/plans/' });
    const { results: approvedPlans } = await db.prepare(`
      SELECT id, department, plan_year, revision, document_code, pdf_file_key, approval_attempt_id, status
      FROM vcc_annual_plans
      WHERE pdf_file_key IS NOT NULL
    `).all();

    const committedKeyMap = new Map();
    for (const p of approvedPlans || []) {
      committedKeyMap.set(p.pdf_file_key, p);
    }

    const objects = (listRes.objects || []).map((obj) => {
      const isCommitted = committedKeyMap.has(obj.key);
      return {
        key: obj.key,
        size: obj.size,
        uploaded_at: obj.uploaded,
        status: isCommitted ? 'OFFICIAL_COMMITTED' : 'UNCOMMITTED_ORPHAN_ATTEMPT',
        plan: committedKeyMap.get(obj.key) || null
      };
    });

    return c.json({
      total_objects: objects.length,
      official_committed_count: objects.filter((o) => o.status === 'OFFICIAL_COMMITTED').length,
      uncommitted_orphan_count: objects.filter((o) => o.status === 'UNCOMMITTED_ORPHAN_ATTEMPT').length,
      objects
    });
  });

  // Reconcile and auto-generate any missing work orders for an approved plan (Idempotent Retry)
  app.post('/api/vcc/plans/:id/reconcile-work-orders', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const id = c.req.param('id');
    const plan = await fetchPlan(db, id);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    if (plan.status !== 'APPROVED') {
      return c.json({ error: 'สร้างหรือซิงค์ใบสั่งงานได้เฉพาะแผนที่ได้รับการอนุมัติแล้วเท่านั้น' }, 409);
    }
    if (!isUserAuthorizedForPlanDept(user, plan.department)) {
      return c.json({ error: 'ไม่มีสิทธิ์จัดการใบสั่งงานของแผนกนี้' }, 403);
    }

    const result = await generateWorkOrdersForApprovedPlan(db, id, user.id, audit);
    return c.json({
      plan: await fetchPlan(db, id),
      work_orders_generation: result
    });
  });

  // Explicit resolution for ambiguous work order candidates during reconciliation
  app.post('/api/vcc/plans/:id/reconcile-work-orders/resolve-ambiguous', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const planId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));

    const cycleId = clean(body.cycle_id, 100);
    const chosenWoId = clean(body.chosen_work_order_id, 100);
    const reason = clean(body.reason, 500);

    if (!cycleId || !chosenWoId) {
      return c.json({ error: 'กรุณาระบุ cycle_id และ chosen_work_order_id' }, 400);
    }
    if (!reason) {
      return c.json({ error: 'กรุณาระบุเหตุผลในการตัดสินใจจับคู่ใบสั่งงาน' }, 400);
    }

    const plan = await fetchPlan(db, planId);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    if (plan.status !== 'APPROVED') {
      return c.json({ error: 'จัดการใบสั่งงานได้เฉพาะแผนที่ได้รับการอนุมัติแล้วเท่านั้น' }, 409);
    }
    if (!isUserAuthorizedForPlanDept(user, plan.department)) {
      return c.json({ error: 'ไม่มีสิทธิ์จัดการใบสั่งงานของแผนกนี้' }, 403);
    }

    const cycle = await db.prepare('SELECT * FROM vcc_plan_cycles WHERE id = ? AND plan_id = ?').bind(cycleId, planId).first();
    if (!cycle) return c.json({ error: 'ไม่พบรอบสอบเทียบที่ระบุในแผนนี้' }, 404);

    const wo = await db.prepare('SELECT * FROM vcc_work_orders WHERE id = ?').bind(chosenWoId).first();
    if (!wo) return c.json({ error: 'ไม่พบใบสั่งงานที่เลือก' }, 404);

    if (wo.asset_id !== cycle.asset_id) {
      return c.json({ error: 'ใบสั่งงานที่เลือกไม่ตรงกับเครื่องมือของรอบสอบเทียบนี้' }, 400);
    }

    if (wo.cycle_id && wo.cycle_id !== cycleId && wo.status !== 'CANCELLED') {
      return c.json({ error: `ใบสั่งงานนี้ถูกจับคู่กับรอบสอบเทียบ ${wo.cycle_id} อยู่แล้ว` }, 409);
    }

    await db.batch([
      db.prepare(`
        UPDATE vcc_work_orders
        SET cycle_id = ?,
            plan_id = ?,
            plan_item_id = ?,
            plan_year = ?,
            updated_at = ${NOW},
            updated_by = ?
        WHERE id = ?
      `).bind(cycleId, planId, cycle.plan_item_id, plan.plan_year, user.id, chosenWoId),
      audit(db, user.id, 'VCC_RECON_AMBIGUOUS_RESOLVED', {
        plan_id: planId,
        cycle_id: cycleId,
        chosen_work_order_id: chosenWoId,
        wo_code: wo.wo_code,
        asset_id: cycle.asset_id,
        reason
      })
    ]);

    const reconResult = await generateWorkOrdersForApprovedPlan(db, planId, user.id, audit);

    return c.json({
      success: true,
      resolved: {
        cycle_id: cycleId,
        work_order_id: chosenWoId,
        wo_code: wo.wo_code,
        reason
      },
      plan: await fetchPlan(db, planId),
      work_orders_generation: reconResult
    });
  });

  // Reject / Return plan for revision (PENDING_REVIEW or PENDING_APPROVAL -> REJECTED) with mandatory reason
  app.post('/api/vcc/plans/:id/reject', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const reason = clean(body.reason, 500);
    if (!reason) {
      return c.json({ error: 'กรุณาระบุเหตุผลในการส่งกลับแก้ไข' }, 400);
    }

    const plan = await fetchPlan(db, id);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    if (plan.status !== 'PENDING_REVIEW' && plan.status !== 'PENDING_APPROVAL') {
      return c.json({ error: 'ส่งกลับแก้ไขได้เฉพาะแผนที่รอทบทวนหรือรออนุมัติเท่านั้น' }, 409);
    }

    const decisionError = (await getPlanDecisionCheck(db))(user, plan, plan.status === 'PENDING_REVIEW');
    if (decisionError) return c.json({ error: decisionError }, 403);

    const batchRes = await db.batch([
      db.prepare(`
        UPDATE vcc_annual_plans
        SET status = 'REJECTED',
            rejected_by = ?,
            rejected_at = ${NOW},
            rejected_reason = ?,
            updated_at = ${NOW},
            updated_by = ?
        WHERE id = ? AND status IN ('PENDING_REVIEW', 'PENDING_APPROVAL')
      `).bind(user.id, reason, user.id, id),
      db.prepare(
        'INSERT INTO audit_log (actor_id, action, details) SELECT ?, ?, ? WHERE changes() > 0'
      ).bind(
        user.id,
        'VCC_PLAN_REJECTED',
        JSON.stringify({
          plan_id: id,
          plan_year: plan.plan_year,
          department: plan.department,
          revision: plan.revision,
          reason,
          stage: plan.status,
          task_reference: plan.status === 'PENDING_REVIEW' ? `api-vcc-plan-${id}-review` : `api-vcc-plan-${id}-approve`,
          next_task_reference: `api-vcc-plan-${id}-revise`,
          before: { status: plan.status },
          after: { status: 'REJECTED' }
        })
      )
    ]);
    if (batchRes?.[0]?.meta?.changes === 0) {
      return c.json({ error: 'แผนนี้ถูกดำเนินการไปแล้ว กรุณารีเฟรชหน้าจอ' }, 409);
    }

    return c.json({ plan: await fetchPlan(db, id) });
  });

  // Get active VCC workflow tasks for the authenticated user based on DCC Master Data & Approval Matrix
  app.get('/api/vcc/tasks', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const planSettings = await loadPlanSettings(db);
    const thresholds = await getThresholds(db, planSettings.approval_doc_type);

    const { results: pendingPlans } = await db.prepare(`
      SELECT * FROM vcc_annual_plans
      WHERE status IN ('PENDING_REVIEW', 'PENDING_APPROVAL', 'REJECTED')
      ORDER BY plan_year DESC, department ASC
    `).all();

    const tasks = [];
    const decide = await getPlanDecisionCheck(db);
    const userDepts = getUserDepartments(user);
    for (const p of (pendingPlans || [])) {
      const planDept = String(p.department || '').toUpperCase();
      const inDept = userDepts.includes(planDept);
      if (p.status === 'PENDING_REVIEW') {
        const isAssignedDirect = Boolean(p.assigned_reviewer_id && user.id === p.assigned_reviewer_id);
        if (!decide(user, p, true) && (inDept || isAssignedDirect)) {
          tasks.push({
            id: `api-vcc-plan-${p.id}-review`,
            planId: p.id,
            referenceId: p.id,
            referenceType: 'VCC_PLAN',
            docCode: p.document_code,
            document_code: p.document_code,
            docTitle: p.title,
            docName: p.title,
            title: `[แผนทวนสอบ VCC ทบทวน] ${p.title} (${p.document_code} Rev.${p.revision})`,
            type: 'Review',
            taskType: 'VCC_PLAN_REVIEW',
            task_type: 'VCC_PLAN_REVIEW',
            category: 'REVIEW',
            department: p.department,
            target_department: p.department,
            owner_dept: p.department,
            required_approval_level: thresholds.required_reviewer_level,
            requesterId: p.prepared_by,
            prepared_by: p.prepared_by,
            assigneeId: p.assigned_reviewer_id,
            assignee_id: p.assigned_reviewer_id,
            status: 'PENDING',
            statusTab: 'PENDING_REVIEW',
            createdAt: p.prepared_at || p.created_at
          });
        }
      } else if (p.status === 'PENDING_APPROVAL') {
        const isAssignedDirect = Boolean(p.assigned_approver_id && user.id === p.assigned_approver_id);
        if (!decide(user, p, false) && (inDept || isAssignedDirect)) {
          tasks.push({
            id: `api-vcc-plan-${p.id}-approve`,
            planId: p.id,
            referenceId: p.id,
            referenceType: 'VCC_PLAN',
            docCode: p.document_code,
            document_code: p.document_code,
            docTitle: p.title,
            docName: p.title,
            title: `[แผนทวนสอบ VCC อนุมัติ] ${p.title} (${p.document_code} Rev.${p.revision})`,
            type: 'Approve',
            taskType: 'VCC_PLAN_APPROVE',
            task_type: 'VCC_PLAN_APPROVE',
            category: 'APPROVE',
            department: p.department,
            target_department: p.department,
            owner_dept: p.department,
            required_approval_level: thresholds.required_approver_level,
            requesterId: p.prepared_by,
            reviewerId: p.reviewed_by,
            assigneeId: p.assigned_approver_id,
            assignee_id: p.assigned_approver_id,
            status: 'PENDING',
            statusTab: 'PENDING_APPROVAL',
            createdAt: p.reviewed_at
          });
        }
      } else if (p.status === 'REJECTED') {
        if (user.id === p.prepared_by || inDept) {
          tasks.push({
            id: `api-vcc-plan-${p.id}-revise`,
            planId: p.id,
            referenceId: p.id,
            referenceType: 'VCC_PLAN',
            docCode: p.document_code,
            document_code: p.document_code,
            docTitle: p.title,
            docName: p.title,
            title: `[แผนทวนสอบ VCC ส่งกลับแก้ไข] ${p.title} (${p.document_code} Rev.${p.revision})`,
            type: 'Revise',
            taskType: 'VCC_PLAN_REVISE',
            task_type: 'VCC_PLAN_REVISE',
            category: 'REVISE',
            department: p.department,
            target_department: p.department,
            owner_dept: p.department,
            assigneeId: p.prepared_by,
            assignee_id: p.prepared_by,
            requesterId: p.prepared_by,
            returnReason: p.rejected_reason,
            status: 'PENDING',
            statusTab: 'REJECTED',
            createdAt: p.rejected_at
          });
        }
      }
    }

    // Work Orders awaiting review (VCC_CALIBRATION_REVIEW) and rejected (VCC_CALIBRATION_REVISE)
    const { results: pendingWos } = await db.prepare(`
      SELECT wo.*, a.asset_code, a.name AS asset_name, a.department AS asset_department
      FROM vcc_work_orders wo
      JOIN vcc_assets a ON a.id = wo.asset_id
      WHERE wo.status IN ('PENDING_REVIEW', 'REJECTED')
      ORDER BY wo.created_at DESC
    `).all();

    for (const wo of (pendingWos || [])) {
      const woDept = wo.department || wo.asset_department;
      const isDeptAllowed = isUserAuthorizedForPlanDept(user, woDept);
      if (wo.status === 'PENDING_REVIEW') {
        // SoD: performer cannot review own work order
        if (isDeptAllowed && user.id !== wo.performed_by && user.approval_level >= thresholds.required_reviewer_level) {
          tasks.push({
            id: `api-vcc-wo-${wo.id}-review`,
            woId: wo.id,
            workOrderId: wo.id,
            referenceId: wo.id,
            referenceType: 'VCC_WORK_ORDER',
            docCode: wo.wo_code,
            document_code: wo.wo_code,
            docTitle: `ใบสั่งงาน ${wo.wo_code} (${wo.asset_code} - ${wo.asset_name})`,
            docName: `ใบสั่งงาน ${wo.wo_code}`,
            title: `[ตรวจรับผลสอบเทียบ VCC] ${wo.wo_code} (${wo.asset_code} - ${wo.asset_name})`,
            type: 'Review',
            taskType: 'VCC_CALIBRATION_REVIEW',
            task_type: 'VCC_CALIBRATION_REVIEW',
            category: 'REVIEW',
            department: woDept,
            target_department: woDept,
            owner_dept: woDept,
            required_approval_level: thresholds.required_reviewer_level,
            requesterId: wo.performed_by,
            prepared_by: wo.performed_by,
            status: 'PENDING',
            statusTab: 'PENDING_REVIEW',
            createdAt: wo.performed_at || wo.created_at
          });
        }
      } else if (wo.status === 'REJECTED') {
        if (user.id === wo.performed_by || user.isDcc || user.isQmr) {
          tasks.push({
            id: `api-vcc-wo-${wo.id}-revise`,
            woId: wo.id,
            workOrderId: wo.id,
            referenceId: wo.id,
            referenceType: 'VCC_WORK_ORDER',
            docCode: wo.wo_code,
            document_code: wo.wo_code,
            docTitle: `ใบสั่งงาน ${wo.wo_code} (${wo.asset_code} - ${wo.asset_name})`,
            docName: `ใบสั่งงาน ${wo.wo_code}`,
            title: `[แก้ไขผลสอบเทียบ VCC ส่งกลับ] ${wo.wo_code} (${wo.asset_code} - ${wo.asset_name})`,
            type: 'Revise',
            taskType: 'VCC_CALIBRATION_REVISE',
            task_type: 'VCC_CALIBRATION_REVISE',
            category: 'REVISE',
            department: woDept,
            target_department: woDept,
            owner_dept: woDept,
            assigneeId: wo.performed_by,
            assignee_id: wo.performed_by,
            requesterId: wo.performed_by,
            returnReason: wo.rejected_reason,
            status: 'PENDING',
            statusTab: 'REJECTED',
            createdAt: wo.rejected_at
          });
        }
      }
    }

    const notifTasks = await fetchNotificationTasks(db, user).catch(() => []);
    tasks.push(...notifTasks);

    return c.json({ tasks });
  });

  // Phase 3.1: Plan Revision Foundation
  // Create a new revision (e.g. Rev.01) from an APPROVED plan (Rev.00)
  const handleCreatePlanRevision = async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const sourcePlanId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));

    const sourcePlan = await fetchPlan(db, sourcePlanId);
    if (!sourcePlan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);

    if (!isUserAuthorizedForPlanDept(user, sourcePlan.department)) {
      return c.json({ error: 'ไม่มีสิทธิ์จัดการแผนของแผนกนี้' }, 403);
    }

    if (sourcePlan.status !== 'APPROVED') {
      return c.json({ error: 'สร้าง Revision ใหม่ได้เฉพาะจากแผนที่ได้รับอนุมัติแล้ว (APPROVED) เท่านั้น' }, 409);
    }

    if (Number(sourcePlan.is_current) !== 1 || sourcePlan.effective_status === 'SUPERSEDED') {
      return c.json({ error: 'สร้าง Revision ใหม่ได้จากแผนฉบับที่มีผลใช้งาน (CURRENT) เท่านั้น' }, 409);
    }

    const revisionReason = clean(body.revision_reason, 1000);
    if (!revisionReason) {
      return c.json({ error: 'กรุณาระบุเหตุผลการขอปรับปรุงแผน (Revision Reason)' }, 400);
    }

    // Check for in-flight active draft revision for the same year and department
    const inFlight = await db.prepare(`
      SELECT id, revision, status
      FROM vcc_annual_plans
      WHERE plan_year = ? AND department = ? AND status IN ('DRAFT', 'PENDING_REVIEW', 'PENDING_APPROVAL')
    `).bind(sourcePlan.plan_year, sourcePlan.department).first();

    if (inFlight) {
      return c.json({
        error: `มีแผนประจำปี ${sourcePlan.plan_year} แผนก ${sourcePlan.department} (Rev.${inFlight.revision}) อยู่ในสถานะ ${inFlight.status} แล้ว กรุณาดำเนินการแผนฉบับนั้นให้เสร็จสิ้นก่อนสร้าง Revision ใหม่`,
        in_flight_plan_id: inFlight.id
      }, 409);
    }

    const nextRevision = getNextRevision(sourcePlan.revision);

    // Verify nextRevision doesn't clash with an existing plan
    const existingRev = await db.prepare(`
      SELECT id FROM vcc_annual_plans
      WHERE plan_year = ? AND department = ? AND revision = ?
    `).bind(sourcePlan.plan_year, sourcePlan.department, nextRevision).first();

    if (existingRev) {
      return c.json({ error: `Revision ${nextRevision} มีอยู่ในระบบแล้ว` }, 409);
    }

    const title = clean(body.title, 300) || sourcePlan.title;
    const newPlanId = crypto.randomUUID();

    // Fetch source plan items
    const { results: sourceItems } = await db.prepare(`
      SELECT * FROM vcc_annual_plan_items
      WHERE plan_id = ?
      ORDER BY sort_order ASC, id ASC
    `).bind(sourcePlanId).all();

    // Fetch source plan cycles
    const { results: rawSourceCycles } = await db.prepare(`
      SELECT * FROM vcc_plan_cycles
      WHERE plan_id = ?
      ORDER BY cycle_seq ASC, id ASC
    `).bind(sourcePlanId).all();

    let sourceCycles = rawSourceCycles || [];

    // If source plan didn't have cycles in vcc_plan_cycles (legacy), derive and backfill them
    if (sourceCycles.length === 0 && sourceItems && sourceItems.length > 0) {
      const derived = [];
      const backfillStmts = [];
      for (const item of sourceItems) {
        let months = [];
        try { months = JSON.parse(item.planned_months || '[]'); } catch { months = []; }
        let seq = 0;
        for (const m of months) {
          seq += 1;
          const cId = crypto.randomUUID();
          const dueDate = computeDueDateForMonth(sourcePlan.plan_year, m, sourcePlan.due_date_rule);
          const cRow = {
            id: cId,
            plan_id: sourcePlan.id,
            plan_item_id: item.id,
            asset_id: item.asset_id,
            cycle_seq: seq,
            planned_month: m,
            baseline_planned_date: dueDate,
            cycle_status: 'SCHEDULED',
            initial_cycle_id: cId,
            plan_revision: sourcePlan.revision
          };
          derived.push(cRow);
          backfillStmts.push(
            db.prepare(`
              INSERT OR IGNORE INTO vcc_plan_cycles (
                id, plan_id, plan_item_id, asset_id, cycle_seq, planned_month,
                baseline_planned_date, cycle_status, initial_cycle_id, plan_revision, created_by
              ) VALUES (?, ?, ?, ?, ?, ?, ?, 'SCHEDULED', ?, ?, ?)
            `).bind(cId, sourcePlan.id, item.id, item.asset_id, seq, m, dueDate, cId, sourcePlan.revision, user.id)
          );
        }
      }
      if (backfillStmts.length > 0) {
        await db.batch(backfillStmts);
      }
      sourceCycles = derived;
    }

    const cyclesByItem = new Map();
    for (const sc of sourceCycles) {
      if (!cyclesByItem.has(sc.plan_item_id)) {
        cyclesByItem.set(sc.plan_item_id, []);
      }
      cyclesByItem.get(sc.plan_item_id).push(sc.initial_cycle_id || sc.id);
    }

    const itemMap = new Map(); // oldItemId -> newItemId
    const itemInserts = [];
    for (const item of (sourceItems || [])) {
      const newItemId = crypto.randomUUID();
      itemMap.set(item.id, newItemId);
      let initialCycleIds = cyclesByItem.get(item.id) || [];
      if (initialCycleIds.length === 0 && item.initial_cycle_ids) {
        try { initialCycleIds = JSON.parse(item.initial_cycle_ids); } catch { initialCycleIds = []; }
      }
      itemInserts.push(
        db.prepare(`
          INSERT INTO vcc_annual_plan_items (
            id, plan_id, asset_id, provider_name, frequency_label, planned_months, due_dates,
            responsible_dept, responsible_label, remarks, sort_order, initial_cycle_ids,
            mpe, acceptance_criteria, calibration_points, created_by, updated_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          newItemId,
          newPlanId,
          item.asset_id,
          item.provider_name,
          item.frequency_label,
          item.planned_months,
          item.due_dates,
          item.responsible_dept,
          item.responsible_label,
          item.remarks,
          item.sort_order,
          JSON.stringify(initialCycleIds),
          item.mpe ?? '',
          item.acceptance_criteria ?? '',
          item.calibration_points ?? '',
          user.id,
          user.id
        )
      );
    }

    const deptProfile = await getDocumentProfileForDept(db, sourcePlan.department);
    const assignedReviewerId = deptProfile?.assigned_reviewer_id || sourcePlan.assigned_reviewer_id || null;
    const assignedApproverId = deptProfile?.assigned_approver_id || sourcePlan.assigned_approver_id || null;
    const formIssueDate = sourcePlan.form_issue_date || deptProfile?.form_issue_date || null;
    const profileSnapshot = sourcePlan.profile_snapshot || (deptProfile ? JSON.stringify({
      department: sourcePlan.department,
      document_code: sourcePlan.document_code,
      revision: nextRevision,
      form_issue_date: formIssueDate,
      title_th: deptProfile.title_th || title,
      min_preparer_level: deptProfile.min_preparer_level || 4,
      assigned_reviewer_id: assignedReviewerId,
      assigned_approver_id: assignedApproverId,
      snapshot_at: new Date().toISOString()
    }) : null);

    const planInsert = db.prepare(`
      INSERT INTO vcc_annual_plans (
        id, plan_year, department, document_code, revision, title, status,
        effective_status, is_current, due_date_rule, prepared_by, parent_plan_id,
        revision_reason, assigned_reviewer_id, assigned_approver_id, form_issue_date, profile_snapshot,
        created_by, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, 'DRAFT', 'PENDING', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      newPlanId,
      sourcePlan.plan_year,
      sourcePlan.department,
      sourcePlan.document_code,
      nextRevision,
      title,
      sourcePlan.due_date_rule,
      user.id,
      sourcePlan.id,
      revisionReason,
      assignedReviewerId,
      assignedApproverId,
      formIssueDate,
      profileSnapshot,
      user.id,
      user.id
    );

    const auditEntry = audit(db, user.id, 'VCC_PLAN_REVISION_CREATED', {
      plan_id: newPlanId,
      plan_year: sourcePlan.plan_year,
      department: sourcePlan.department,
      revision: nextRevision,
      parent_plan_id: sourcePlan.id,
      parent_revision: sourcePlan.revision,
      revision_reason: revisionReason,
      items_cloned: itemInserts.length
    });

    try {
      await db.batch([
        planInsert,
        ...itemInserts,
        auditEntry
      ]);
    } catch (err) {
      if (isUnique(err)) {
        return c.json({ error: `Revision ${nextRevision} ของแผนประจำปี ${sourcePlan.plan_year} มีอยู่ในระบบแล้ว` }, 409);
      }
      throw err;
    }

    return c.json({
      plan: await fetchPlan(db, newPlanId),
      parent_plan: sourcePlan,
      cloned_items_count: itemInserts.length
    }, 201);
  };

  app.post('/api/vcc/plans/:id/revisions', requireAuth, requireVccAccess, handleCreatePlanRevision);
  app.post('/api/vcc/plans/:id/revise', requireAuth, requireVccAccess, handleCreatePlanRevision);

  // Get revision history for a plan (all revisions for plan_year & department)
  app.get('/api/vcc/plans/:id/revisions', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const id = c.req.param('id');
    const plan = await fetchPlan(db, id);
    if (!plan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    const user = c.get('user');
    const isAssigned = Boolean((plan.assigned_reviewer_id && plan.assigned_reviewer_id === user.id) ||
      (plan.assigned_approver_id && plan.assigned_approver_id === user.id));
    if (!canReadVccDepartment(user, plan.department) && !isAssigned) return c.json(VCC_DEPT_FORBIDDEN, 403);

    const { results } = await db.prepare(`
      SELECT p.*,
        p_parent.revision AS parent_revision,
        d.name_th AS department_name_th,
        u_prep.name AS prepared_by_name,
        u_app.name AS approved_by_name,
        (SELECT COUNT(*) FROM vcc_annual_plan_items i WHERE i.plan_id = p.id) AS item_count,
        (SELECT COUNT(*) FROM vcc_plan_cycles c WHERE c.plan_id = p.id) AS cycle_count
      FROM vcc_annual_plans p
      LEFT JOIN vcc_annual_plans p_parent ON p_parent.id = p.parent_plan_id
      LEFT JOIN departments d ON d.code = p.department
      LEFT JOIN users u_prep ON u_prep.id = p.prepared_by
      LEFT JOIN users u_app ON u_app.id = p.approved_by
      WHERE p.plan_year = ? AND p.department = ?
      ORDER BY p.revision ASC
    `).bind(plan.plan_year, plan.department).all();

    return c.json({
      plan_year: plan.plan_year,
      department: plan.department,
      current_plan_id: plan.id,
      revisions: results || []
    });
  });

  // Phase 3.1: Revision Snapshot & Diff Engine
  // Pure comparison between target plan revision and base plan revision (zero mutation of work orders)
  app.get('/api/vcc/plans/:id/diff', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const id = c.req.param('id');
    const targetPlan = await fetchPlan(db, id);
    if (!targetPlan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);
    const user = c.get('user');
    const isAssigned = Boolean((targetPlan.assigned_reviewer_id && targetPlan.assigned_reviewer_id === user.id) ||
      (targetPlan.assigned_approver_id && targetPlan.assigned_approver_id === user.id));
    if (!canReadVccDepartment(user, targetPlan.department) && !isAssigned) return c.json(VCC_DEPT_FORBIDDEN, 403);

    const compareToId = c.req.query('compare_to') || targetPlan.parent_plan_id;
    let basePlan = null;
    if (compareToId) {
      basePlan = await fetchPlan(db, compareToId);
      if (!basePlan) {
        return c.json({ error: 'ไม่พบแผนการสอบเทียบฉบับอ้างอิงที่ระบุ' }, 404);
      }
      if (!canReadVccDepartment(c.get('user'), basePlan.department)) return c.json(VCC_DEPT_FORBIDDEN, 403);
    } else {
      // Find prior approved revision in the same plan year and department
      basePlan = await db
        .prepare(
          `SELECT * FROM vcc_annual_plans
           WHERE plan_year = ? AND department = ? AND status = 'APPROVED' AND revision < ?
           ORDER BY revision DESC LIMIT 1`
        )
        .bind(targetPlan.plan_year, targetPlan.department, targetPlan.revision)
        .first();
    }

    const diffResult = await computePlanDiff(db, targetPlan, basePlan);
    return c.json(diffResult);
  });

  // Phase 3.1: Explicit Diff Conflict Resolution
  // Allows user to explicitly pair ambiguous cycles and record resolution audit trail
  app.post('/api/vcc/plans/:id/diff/resolve-conflicts', requireAuth, requireVccAccess, async (c) => {
    const db = c.env.DB;
    const user = c.get('user');
    const planId = c.req.param('id');
    const targetPlan = await fetchPlan(db, planId);
    if (!targetPlan) return c.json({ error: 'ไม่พบแผนการสอบเทียบประจำปี' }, 404);

    if (!isUserAuthorizedForPlanDept(user, targetPlan.department)) {
      return c.json({ error: 'ไม่มีสิทธิ์แก้ไขข้อขัดแย้งของแผนประจำปีในแผนกนี้' }, 403);
    }

    if (targetPlan.status === 'APPROVED') {
      return c.json({ error: 'ไม่สามารถแก้ไขความขัดแย้งของแผนที่ได้รับการอนุมัติแล้วได้ (APPROVED plan is immutable)' }, 400);
    }

    let body = {};
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'รูปแบบข้อมูล JSON ไม่ถูกต้อง' }, 400);
    }

    const resolutionReason = clean(body.resolution_reason, 1000);
    if (!resolutionReason) {
      return c.json({ error: 'กรุณาระบุเหตุผลการแก้ไขความขัดแย้ง (resolution_reason)' }, 400);
    }

    const resolutions = Array.isArray(body.resolutions) ? body.resolutions : [];
    if (resolutions.length === 0) {
      return c.json({ error: 'กรุณาระบุรายการแก้ไขความขัดแย้ง (resolutions)' }, 400);
    }

    const auditDetails = [];
    const updateStmts = [];

    for (const res of resolutions) {
      const assetId = res.asset_id;
      const itemId = res.item_id;

      let itemRow = null;
      if (itemId) {
        itemRow = await db.prepare('SELECT * FROM vcc_annual_plan_items WHERE id = ? AND plan_id = ?').bind(itemId, planId).first();
      } else if (assetId) {
        itemRow = await db.prepare('SELECT * FROM vcc_annual_plan_items WHERE asset_id = ? AND plan_id = ?').bind(assetId, planId).first();
      }

      if (!itemRow) {
        return c.json({ error: `ไม่พบรายการเครื่องมือที่ระบุ (asset_id: ${assetId || itemId}) ในแผนนี้` }, 400);
      }

      let plannedMonths = [];
      try { plannedMonths = JSON.parse(itemRow.planned_months || '[]'); } catch { plannedMonths = []; }
      const cleanMonths = plannedMonths.filter((m) => Number.isInteger(m) && m >= 1 && m <= 12).sort((a, b) => a - b);

      let initialCycleIds = [];
      try { initialCycleIds = JSON.parse(itemRow.initial_cycle_ids || '[]'); } catch { initialCycleIds = []; }
      while (initialCycleIds.length < cleanMonths.length) {
        initialCycleIds.push(null);
      }

      const usedTargetIndices = new Set();
      const mappings = Array.isArray(res.mappings) ? res.mappings : (res.base_cycle_id ? [res] : []);

      for (const m of mappings) {
        let targetIndex = -1;

        // 1. Direct Stable Sequence Match (1-based sequence or 0-based index)
        if (m.target_cycle_seq !== undefined && Number.isInteger(Number(m.target_cycle_seq))) {
          const s = Number(m.target_cycle_seq);
          if (s >= 1 && s <= cleanMonths.length) {
            targetIndex = s - 1;
          }
        } else if (m.cycle_index !== undefined && Number.isInteger(Number(m.cycle_index))) {
          const idx = Number(m.cycle_index);
          if (idx >= 0 && idx < cleanMonths.length) {
            targetIndex = idx;
          }
        } else if (m.target_cycle_id) {
          // Stable Cycle Identity Match by Cycle ID
          targetIndex = initialCycleIds.findIndex((cid, i) => cid === m.target_cycle_id || `${itemRow.id}-c${i + 1}` === m.target_cycle_id);
        }

        // 2. Unambiguous Month Match (tracks used indices to support duplicate months)
        if (targetIndex === -1 && m.target_month !== undefined) {
          const targetMonth = Number(m.target_month);
          for (let i = 0; i < cleanMonths.length; i++) {
            if (cleanMonths[i] === targetMonth && !usedTargetIndices.has(i)) {
              targetIndex = i;
              break;
            }
          }
        }

        if (targetIndex === -1 || targetIndex >= cleanMonths.length) {
          return c.json({
            error: `ไม่สามารถจับคู่รอบเป้าหมาย (target_month: ${m.target_month ?? 'N/A'}, seq: ${m.target_cycle_seq ?? m.cycle_index ?? 'N/A'}) ในรายการเครื่องมือ ${itemRow.asset_id} ได้`
          }, 400);
        }

        usedTargetIndices.add(targetIndex);
        const baseCycleId = m.base_cycle_id;

        // Evidence Protection: Verify CLOSED Work Orders
        let closedWoInfo = null;
        if (baseCycleId) {
          const closedWo = await db.prepare(`
            SELECT id, wo_code, status, cycle_id, cycle_key, certificate_no
            FROM vcc_work_orders
            WHERE (cycle_id = ? OR cycle_key = ?) AND status = 'CLOSED'
          `).bind(baseCycleId, baseCycleId).first();

          if (closedWo) {
            closedWoInfo = {
              wo_id: closedWo.id,
              wo_code: closedWo.wo_code,
              certificate_no: closedWo.certificate_no
            };
          }
        } else {
          // If trying to clear or nullify a cycle: check if it previously had a CLOSED Work Order
          const priorCid = initialCycleIds[targetIndex];
          if (priorCid) {
            const closedWoPrior = await db.prepare(`
              SELECT id, wo_code FROM vcc_work_orders WHERE (cycle_id = ? OR cycle_key = ?) AND status = 'CLOSED'
            `).bind(priorCid, priorCid).first();
            if (closedWoPrior) {
              return c.json({
                error: `ไม่อนุญาตให้ปลดหรือลบรอบการสอบเทียบที่มีใบสั่งงานปิดสมบูรณ์แล้ว (CLOSED Work Order: ${closedWoPrior.wo_code})`
              }, 400);
            }
          }
        }

        initialCycleIds[targetIndex] = baseCycleId || crypto.randomUUID();
        auditDetails.push({
          asset_id: itemRow.asset_id,
          target_cycle_seq: targetIndex + 1,
          target_month: cleanMonths[targetIndex],
          base_cycle_id: baseCycleId,
          assigned_initial_cycle_id: initialCycleIds[targetIndex],
          closed_work_order: closedWoInfo
        });
      }

      updateStmts.push(
        db.prepare(`
          UPDATE vcc_annual_plan_items
          SET initial_cycle_ids = ?, updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), updated_by = ?
          WHERE id = ?
        `).bind(JSON.stringify(initialCycleIds), user.id, itemRow.id)
      );
    }

    const auditEntry = audit(db, user.id, 'VCC_DIFF_CONFLICT_RESOLVED', {
      plan_id: planId,
      resolution_reason: resolutionReason,
      resolutions_count: auditDetails.length,
      details: auditDetails
    });

    await db.batch([...updateStmts, auditEntry]);

    const compareToId = targetPlan.parent_plan_id;
    let basePlan = null;
    if (compareToId) {
      basePlan = await fetchPlan(db, compareToId);
    } else {
      basePlan = await db
        .prepare(
          `SELECT * FROM vcc_annual_plans
           WHERE plan_year = ? AND department = ? AND status = 'APPROVED' AND revision < ?
           ORDER BY revision DESC LIMIT 1`
        )
        .bind(targetPlan.plan_year, targetPlan.department, targetPlan.revision)
        .first();
    }

    const updatedDiff = await computePlanDiff(db, targetPlan, basePlan);

    return c.json({
      success: true,
      message: 'แก้ไขความขัดแย้งสำเร็จ',
      resolution_reason: resolutionReason,
      resolved_items_count: auditDetails.length,
      diff: updatedDiff
    });
  });
};

