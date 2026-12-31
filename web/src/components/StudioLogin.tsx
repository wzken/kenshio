import { KeyRound, Moon, ShieldCheck, Sparkles, Sun } from 'lucide-react';
import type { AuthSessionState } from '../lib/use-auth-session';
import { Button, Input, PasswordInput } from './ui/coss';

interface Props {
  auth: AuthSessionState;
  dark: boolean;
  toggleTheme: () => void;
}

export function StudioLogin({ auth, dark, toggleTheme }: Props) {
  if (!auth.authChecked) return <div role="status" className="m-auto flex items-center gap-3 text-sm text-[var(--coss-muted)]">
    <Sparkles className="size-5 animate-pulse" />正在连接 Kenshio 控制台…
  </div>;
  return <main className="relative flex min-h-0 flex-1 overflow-y-auto bg-[var(--coss-surface-subtle)] px-4 py-16 text-[var(--coss-text)]">
    <div className="absolute right-5 top-5">
      <Button variant="outline" size="icon" onClick={toggleTheme} aria-label={dark ? '切换浅色模式' : '切换深色模式'}>
        {dark ? <Sun className="size-4" /> : <Moon className="size-4" />}
      </Button>
    </div>
    <section className="m-auto w-full max-w-[408px] rounded-[24px] border border-[var(--coss-border)] bg-[var(--coss-surface)] p-6 shadow-[var(--coss-shadow-sm)] sm:p-8">
      <div className="flex items-center gap-2 text-[17px] font-bold"><Sparkles className="size-5 text-[var(--coss-brand-fg)]" />Kenshio</div>
      <h1 className="mb-6 mt-5 text-[23px] font-semibold">登录栞汐控制台</h1>
      <form onSubmit={auth.submitLogin} className="space-y-5 text-[13px]">
        <div className="space-y-2">
          <label htmlFor="kenshio-login-password" className="flex items-center gap-1.5 font-medium"><KeyRound className="size-3.5" />管理员密码</label>
          <PasswordInput id="kenshio-login-password" autoComplete="current-password" autoFocus required placeholder="请输入控制台访问密码"
            value={auth.loginPassword} onChange={e => auth.setLoginPassword(e.target.value)} />
        </div>
        <div className="space-y-2">
          <label htmlFor="kenshio-login-totp" className="flex flex-wrap items-center gap-1.5 font-medium"><ShieldCheck className="size-3.5" />动态码或恢复码
            <span className="font-normal text-[var(--coss-muted)]">仅开启两步验证时填写</span></label>
          <Input id="kenshio-login-totp" autoComplete="one-time-code" maxLength={24} placeholder="6 位动态码或恢复码"
            value={auth.loginTotp} onChange={e => auth.setLoginTotp(e.target.value)} />
        </div>
        {auth.loginError && <p role="alert" className="text-rose-700 dark:text-rose-300">{auth.loginError}</p>}
        <Button type="submit" variant="brand" size="md" loading={auth.loggingIn} className="w-full">{auth.loggingIn ? '验证中…' : '登录控制台'}</Button>
      </form>
      <p className="mt-5 text-xs leading-relaxed text-[var(--coss-muted)]">首次启动未设置密码时，请在服务端启动日志中查看随机密码。登录后可在系统设置中修改。</p>
    </section>
  </main>;
}
