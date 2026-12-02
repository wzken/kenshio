import * as React from 'react';
import { authHeaders, errorCopy, getAuthToken, setAuthToken } from './utils';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface AuthSessionOptions {
  onAuthenticated: () => Promise<void>;
  onSessionEnded: () => void;
}

export interface AuthSessionState {
  authChecked: boolean;
  authenticated: boolean;
  authDisabled: boolean;
  loginPassword: string;
  setLoginPassword: (value: string) => void;
  loginTotp: string;
  setLoginTotp: (value: string) => void;
  loginError: string;
  loggingIn: boolean;
  submitLogin: (event: React.FormEvent) => Promise<void>;
  logout: () => Promise<void>;
}

export function useAuthSession({
  onAuthenticated,
  onSessionEnded,
}: AuthSessionOptions): AuthSessionState {
  const [authChecked, setAuthChecked] = React.useState(false);
  const [authenticated, setAuthenticated] = React.useState(false);
  const [authDisabled, setAuthDisabled] = React.useState(false);
  const [loginPassword, setLoginPassword] = React.useState('');
  const [loginTotp, setLoginTotp] = React.useState('');
  const [loginError, setLoginError] = React.useState('');
  const [loggingIn, setLoggingIn] = React.useState(false);

  const endSession = React.useCallback(() => {
    setAuthToken('');
    setAuthenticated(false);
    onSessionEnded();
  }, [onSessionEnded]);

  React.useEffect(() => {
    let active = true;
    const onUnauthorized = () => {
      endSession();
    };
    window.addEventListener('kenshio:unauthorized', onUnauthorized);

    (async () => {
      try {
        const res = await fetch('/api/auth/status', { headers: authHeaders() });
        const data = (await res.json().catch(() => ({}))) as {
          authenticated?: boolean;
          authDisabled?: boolean;
        };
        if (!active) return;
        const authed = Boolean(data.authenticated);
        setAuthenticated(authed);
        setAuthDisabled(Boolean(data.authDisabled));
        if (authed) await onAuthenticated();
      } finally {
        if (active) setAuthChecked(true);
      }
    })();

    return () => {
      active = false;
      window.removeEventListener('kenshio:unauthorized', onUnauthorized);
      onSessionEnded();
    };
  }, [endSession, onAuthenticated, onSessionEnded]);

  const submitLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!loginPassword.trim() || loggingIn) return;
    setLoggingIn(true);
    setLoginError('');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: loginPassword,
          ...(loginTotp.trim() ? { totpCode: loginTotp.trim() } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
      if (!res.ok || !data.token) throw new Error(data.error || '登录失败');
      setAuthToken(data.token);
      setLoginPassword('');
      setLoginTotp('');
      await onAuthenticated();
      if (!getAuthToken()) throw new Error('会话初始化失败，请重试登录');
      setAuthenticated(true);
    } catch (err: unknown) {
      const detail = errorMessage(err);
      if (/2FA|TOTP|安全校验|动态验证码/i.test(detail)) {
        setLoginError('动态验证码不对或已过期，请稍后重新输入；没开两步验证可以留空。');
      } else if (/密码|password/i.test(detail)) {
        setLoginError('密码不对。首次使用请到服务端控制台日志找随机初始密码；登录后可在「系统设置」修改密码。');
      } else {
        setLoginError(errorCopy('登录失败', '请检查密码后重试；忘记密码可查看服务端控制台日志里的初始密码', err));
      }
    } finally {
      setLoggingIn(false);
    }
  };

  const logout = async () => {
    await fetch('/api/auth/logout', { method: 'POST', headers: authHeaders() }).catch(() => {});
    endSession();
  };

  return {
    authChecked,
    authenticated,
    authDisabled,
    loginPassword,
    setLoginPassword,
    loginTotp,
    setLoginTotp,
    loginError,
    loggingIn,
    submitLogin,
    logout,
  };
}
