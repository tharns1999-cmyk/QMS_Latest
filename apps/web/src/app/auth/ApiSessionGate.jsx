import React, { useEffect, useState } from 'react';
import { apiUrl, getToken, SESSION_EXPIRED_EVENT } from '../../api/client';
import { clearSession, finishSignIn, loadAuthMode, login, restoreSession, takeLoginError, takeMicrosoftToken, verifyTwoFactor } from '../../api/session';
import ChangePasswordForm from './ChangePasswordForm';
import TwoFactorSetup from './TwoFactorSetup';

// What still stands between this user and the app, in the order the server asks for it.
const stateFor = (user) => (user?.mustChangePassword ? 'change' : user?.mustSetUpTwoFactor ? 'setup2fa' : 'in');

// The second step of sign-in: a code from the authenticator app, or a recovery code when the phone is lost.
const TwoFactorStep = ({ challenge, onUser, onBack }) => {
  const [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);
  const [trustDevice, setTrustDevice] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onUser(await verifyTwoFactor(challenge, { ...(recovery ? { recoveryCode: code } : { code: code.replace(/\s/g, '') }), trustDevice }));
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <div className="min-h-full flex items-center justify-center bg-slate-50 p-4">
      <form onSubmit={submit} className="w-full max-w-sm bg-white border border-slate-200 rounded-2xl shadow-sm p-6 space-y-4">
        <div>
          <h1 className="text-lg font-bold text-slate-900">ยืนยันตัวตนสองขั้นตอน</h1>
          <p className="text-xs text-slate-500 mt-0.5">{recovery ? 'กรอกรหัสสำรองที่เก็บไว้ (ใช้ได้รหัสละครั้งเดียว)' : 'เปิดแอปยืนยันตัวตนในโทรศัพท์ แล้วกรอกรหัส 6 หลัก'}</p>
        </div>
        <label className="block text-xs font-semibold text-slate-700">
          {recovery ? 'รหัสสำรอง' : 'รหัส 6 หลัก'}
          <input required autoFocus inputMode={recovery ? 'text' : 'numeric'} autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)}
            className="mt-1 w-full h-9 px-3 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500" />
        </label>
        <label className="flex items-center gap-2 text-xs text-slate-600">
          <input type="checkbox" checked={trustDevice} onChange={(e) => setTrustDevice(e.target.checked)} />จดจำอุปกรณ์นี้ (ไม่ต้องกรอกรหัสอีกระยะหนึ่ง) — ใช้เฉพาะเครื่องส่วนตัว
        </label>
        {error && <p role="alert" className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{error}</p>}
        <button type="submit" disabled={busy}
          className="w-full h-9 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg cursor-pointer">{busy ? 'กำลังตรวจสอบ...' : 'ยืนยัน'}</button>
        <div className="flex justify-between text-xs text-slate-500">
          <button type="button" className="hover:text-slate-800 cursor-pointer" onClick={() => { setRecovery(!recovery); setCode(''); setError(''); }}>{recovery ? 'ใช้รหัสจากแอป' : 'โทรศัพท์หาย? ใช้รหัสสำรอง'}</button>
          <button type="button" className="hover:text-slate-800 cursor-pointer" onClick={onBack}>กลับ</button>
        </div>
      </form>
    </div>
  );
};

// With the company Microsoft account there is nothing to type: the person goes to Microsoft and comes back signed in.
const MicrosoftSignIn = ({ notice }) => (
  <div className="min-h-full flex items-center justify-center bg-slate-50 p-4">
    <div className="w-full max-w-sm bg-white border border-slate-200 rounded-2xl shadow-sm p-6 space-y-4">
      <div>
        <h1 className="text-lg font-bold text-slate-900">QMS Portal</h1>
        <p className="text-xs text-slate-500 mt-0.5">เข้าสู่ระบบควบคุมเอกสาร ด้วยบัญชี Microsoft ของบริษัท</p>
      </div>
      {notice && <p role="alert" className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{notice}</p>}
      <a href={apiUrl('/api/auth/entra/login')}
        className="flex items-center justify-center w-full h-9 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg cursor-pointer">เข้าสู่ระบบด้วย Microsoft</a>
    </div>
  </div>
);

const LoginPage = ({ onLogin, notice = '' }) => {
  const [mode, setMode] = useState('password');
  useEffect(() => { loadAuthMode().then(setMode); }, []);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [challenge, setChallenge] = useState(null);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await login(email.trim(), password);
      if (result.twoFactorChallenge) {
        setChallenge(result.twoFactorChallenge);
        setBusy(false);
      } else {
        onLogin(result);
      }
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  if (mode === 'entra') return <MicrosoftSignIn notice={notice} />;
  if (challenge) return <TwoFactorStep challenge={challenge} onUser={onLogin} onBack={() => setChallenge(null)} />;

  return (
    <div className="min-h-full flex items-center justify-center bg-slate-50 p-4">
      <form onSubmit={submit} className="w-full max-w-sm bg-white border border-slate-200 rounded-2xl shadow-sm p-6 space-y-4">
        <div>
          <h1 className="text-lg font-bold text-slate-900">QMS Portal</h1>
          <p className="text-xs text-slate-500 mt-0.5">เข้าสู่ระบบควบคุมเอกสาร</p>
        </div>
        <label className="block text-xs font-semibold text-slate-700">
          {mode === 'username' ? 'ชื่อผู้ใช้' : 'อีเมล'}
          <input type={mode === 'username' ? 'text' : 'email'} autoCapitalize="none" spellCheck={false} required autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)}
            className="mt-1 w-full h-9 px-3 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500" />
        </label>
        <label className="block text-xs font-semibold text-slate-700">
          รหัสผ่าน
          <input type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)}
            className="mt-1 w-full h-9 px-3 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/30 focus:border-blue-500" />
        </label>
        {(error || notice) && <p role="alert" className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{error || notice}</p>}
        <button type="submit" disabled={busy}
          className="w-full h-9 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg cursor-pointer">
          {busy ? 'กำลังเข้าสู่ระบบ...' : 'เข้าสู่ระบบ'}
        </button>
      </form>
    </div>
  );
};

// API mode only: nothing renders until the server has confirmed who the user is.
const ApiSessionGate = ({ children }) => {
  // Back from the Microsoft sign-in: the token is in the address fragment and a refusal is in the query.
  const [notice] = useState(() => { takeMicrosoftToken(); return takeLoginError(); });
  const [state, setState] = useState(() => (getToken() ? 'loading' : 'out'));

  useEffect(() => {
    const signOut = () => {
      clearSession();
      setState('out');
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, signOut);
    if (getToken()) restoreSession().then((user) => setState(stateFor(user)), signOut);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, signOut);
  }, []);

  if (state === 'loading') {
    return <div className="h-full flex items-center justify-center text-sm text-slate-500">กำลังโหลด...</div>;
  }
  if (state === 'out') return <LoginPage notice={notice} onLogin={(user) => setState(stateFor(user))} />;
  if (state === 'change') {
    return (
      <div className="min-h-full flex items-center justify-center bg-slate-50 p-4">
        <ChangePasswordForm forced onDone={(user) => setState(stateFor(user))} onCancel={() => window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT))} />
      </div>
    );
  }
  if (state === 'setup2fa') {
    return (
      <div className="min-h-full flex items-center justify-center bg-slate-50 p-4">
        <TwoFactorSetup onDone={() => finishSignIn().then(() => setState('in'), () => window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT)))}
          onCancel={() => window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT))} />
      </div>
    );
  }
  return children;
};

export default ApiSessionGate;
