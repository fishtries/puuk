import React, { useLayoutEffect, useRef, useState } from 'react';
import { motion, AnimatePresence, useIsPresent, useReducedMotion } from 'framer-motion';
import { X, Lock, ArrowRight, ArrowUpRight, Eye, EyeOff, LoaderCircle } from 'lucide-react';
import { ApiRequestError } from '../../api/client';
import { usePlayerStore } from '../../store/usePlayerStore';
import { useAuthStore } from '../../store/useAuthStore';
import { Aurora } from '../../../preview/Aurora';
import styles from './LoginModal.module.css';

// Plane only, extracted from https://github.com/simple-icons/simple-icons/blob/develop/icons/telegram.svg
function TelegramIcon({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="3 4 16 16" fill="currentColor" aria-hidden="true">
      <path d="M16.906 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/>
    </svg>
  );
}

const settle = { type: 'spring', stiffness: 280, damping: 33 } as const;

function LoginFields({ mode, children, onMeasure }: React.PropsWithChildren<{
  mode: 'code' | 'password';
  onMeasure: (height: number) => void;
}>) {
  const present = useIsPresent();
  const reduced = useReducedMotion();
  const fields = useRef<HTMLDivElement>(null);
  const offset = mode === 'code' ? -10 : 10;

  // Only the incoming panel drives the height, including wrapped hints and errors.
  useLayoutEffect(() => {
    const panel = fields.current;
    if (!present || !panel) return;
    const measure = () => onMeasure(panel.getBoundingClientRect().height);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    panel.querySelector('input')?.focus();
    return () => observer.disconnect();
  }, [present, onMeasure]);

  return (
    <motion.div
      ref={fields}
      inert={!present}
      aria-hidden={!present}
      className={styles.modePanel}
      data-mode={mode}
      initial={reduced ? false : { opacity: 0, x: offset }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ x: settle, opacity: { duration: 0.22, delay: mode === 'password' ? 0.13 : 0.08, ease: 'easeOut' } }}
      exit={reduced ? undefined : { opacity: 0, x: offset, transition: { duration: 0.12, ease: 'easeOut' } }}
    >
      {children}
    </motion.div>
  );
}

export const LoginModal: React.FC<{ mandatory?: boolean; onCancelDestination?: () => void }> = ({
  mandatory = false,
  onCancelDestination,
}) => {
  const reduced = useReducedMotion();
  const isLoginOpen = usePlayerStore((state) => state.isLoginOpen);
  const setIsLoginOpen = usePlayerStore((state) => state.setIsLoginOpen);

  const [panelHeight, setPanelHeight] = useState<number>();
  const [authMode, setAuthMode] = useState<'code' | 'password'>('code');
  const digits = useRef<HTMLLabelElement>(null);
  const [telegramCode, setTelegramCode] = useState('');
  const [username, setUsername] = useState('');
  const [visible, setVisible] = useState(false);
  const [password, setPassword] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const { login, loginWithTelegramCode, isLoading, error: authError } = useAuthStore();

  function shakeCode() {
    if (reduced) return;
    digits.current?.animate(
      [0, -7, 6, -4, 2, 0].map(x => ({ transform: `translateX(${x}px)`, easing: 'ease-in-out' })),
      { duration: 420 },
    );
  }

  function selectMode(mode: 'code' | 'password') {
    setLocalError(null);
    useAuthStore.setState({ error: null });
    setVisible(false);
    setAuthMode(mode);
  }

  const handleClose = () => {
    setIsLoginOpen(false);
    setLocalError(null);
  };

  async function submitLogin(code: string) {
    // Enter and automatic submission can arrive before React disables the button.
    if (useAuthStore.getState().isLoading) return;
    setLocalError(null);

    try {
      if (authMode === 'code') {
        if (code.length !== 6) {
          shakeCode();
          setLocalError('Введите все шесть цифр кода');
          return;
        }
        await loginWithTelegramCode(code);
      } else {
        if (!username.trim() || !password) {
          setLocalError('Заполните имя пользователя и пароль');
          return;
        }
        await login({ username: username.trim(), password });
      }
      handleClose();
    } catch (error) {
      // Keep the code available for manual retry after a network failure.
      if (authMode === 'code' && error instanceof ApiRequestError && [400, 401].includes(error.status)) {
        setTelegramCode('');
        digits.current?.control?.focus();
        shakeCode();
      }
    }
  }

  function changeCode(event: React.ChangeEvent<HTMLInputElement>) {
    const code = event.currentTarget.value.replace(/\D/g, '').slice(0, 6);
    if (code === telegramCode) return;
    setTelegramCode(code);
    setLocalError(null);
    if (authError) useAuthStore.setState({ error: null });
    if (code.length === 6) void submitLogin(code);
  }

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    void submitLogin(telegramCode);
  }

  return (
    <AnimatePresence>
      {(isLoginOpen || mandatory) && (
        <div
          className={styles.backdrop}
          data-mandatory={mandatory}
          onClick={mandatory ? undefined : handleClose}
        >
          {mandatory && <div className={styles.brand} aria-hidden="true">
            <div className={styles.light}>
              <Aurora slot={0} pattern="arc" playing={false} loading={false} />
            </div>
            <span>puuk</span>
          </div>}
          <motion.div
            className={styles.modal}
            onClick={(e) => e.stopPropagation()}
            initial={reduced ? false : { opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reduced ? undefined : { opacity: 0, y: 8 }}
            transition={{ y: settle, opacity: { duration: 0.2 } }}
            role="dialog"
            aria-modal="true"
            aria-label="Вход в аккаунт"
          >
            <header className={styles.header}>
              <h2 className={styles.title}>{mandatory?'Вход':'Вход в Puuk'}</h2>
              {(!mandatory || onCancelDestination) && (
                <button
                  type="button"
                  className={styles.closeBtn}
                  onClick={onCancelDestination ?? handleClose}
                  aria-label={onCancelDestination ? 'Отменить переход по ссылке' : 'Закрыть окно'}
                >
                  <X size={18} />
                </button>
              )}
            </header>

            <motion.form
              className={styles.form}
              onSubmit={handleSubmit}
              initial={false}
              animate={{ height: reduced ? 'auto' : panelHeight ?? 'auto' }}
              transition={settle}
            >
              <AnimatePresence initial={false}>
                <LoginFields key={authMode} mode={authMode} onMeasure={setPanelHeight}>
                  {authMode === 'code' ? (
                    <>
                      <div className={styles.botPrompt}>
                        <p id="puuk-code-help" className={styles.hint}>
                          Отправьте <code>/code</code> боту и введите код из ответа.
                        </p>
                        <a
                          className={styles.botLink}
                          aria-label="Открыть бота в Telegram"
                          href="https://t.me/music_to_puuk_bot?text=%2Fcode"
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <TelegramIcon size={18} />
                          Открыть бота
                          <ArrowUpRight size={15} aria-hidden="true" />
                        </a>
                      </div>
                      <label ref={digits} className={styles.digits}>
                        <input type="text" id="puuk-code" aria-label="Одноразовый код" autoComplete="one-time-code" inputMode="numeric"
                          aria-describedby="puuk-code-help" value={telegramCode}
                          readOnly={isLoading}
                          onChange={changeCode}
                          onClick={e=>{const el=e.currentTarget;el.setSelectionRange(el.value.length,el.value.length)}}
                        />
                        {Array.from({ length: 6 }, (_, i) => (
                          <span key={i} aria-hidden="true" data-active={i === Math.min(5, telegramCode.length)}>
                            <AnimatePresence custom={authError && !telegramCode ? (5 - i) * 0.025 : 0}>
                              {telegramCode[i] && (
                                <motion.b
                                  key="digit"
                                  initial={reduced ? false : { opacity: 0, y: 4 }}
                                  animate={{ opacity: 1, y: 0, scale: 1 }}
                                  transition={{ duration: reduced ? 0 : 0.16, ease: 'easeOut' }}
                                  exit={reduced ? undefined : 'clear'}
                                  variants={{
                                    clear: (delay: number) => ({
                                      opacity: 0, y: -6, scale: 0.86,
                                      transition: { duration: 0.18, delay, ease: 'easeInOut' },
                                    }),
                                  }}
                                >
                                  {telegramCode[i]}
                                </motion.b>
                              )}
                            </AnimatePresence>
                          </span>
                        ))}
                      </label>
                    </>
                  ) : (
                    <>
                      <div className={styles.fieldGroup}>
                        <label className={styles.label} htmlFor="puuk-user">
                          Имя пользователя
                        </label>
                        <input
                          type="text"
                          id="puuk-user"
                          autoComplete="username"
                          value={username}
                          onChange={(e) => setUsername(e.target.value)}
                          className={styles.input}
                        />
                      </div>
                      <div className={styles.fieldGroup}>
                        <label className={styles.label} htmlFor="puuk-password">
                          Пароль
                        </label>
                        <div className={styles.secret}>
                          <input
                            type={visible ? 'text' : 'password'}
                            id="puuk-password"
                            autoComplete="current-password"
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            className={styles.input}
                          />
                          <button
                            type="button"
                            aria-label={visible ? 'Скрыть пароль' : 'Показать пароль'}
                            onClick={() => setVisible(!visible)}
                          >
                            {visible ? <EyeOff size={19} /> : <Eye size={19} />}
                          </button>
                        </div>
                      </div>
                    </>
                  )}

                  {(localError || authError) && (
                    <div className={styles.feedback}>
                      <div role="alert" className={styles.errorAlert}>
                        {localError || authError}
                      </div>
                      {authMode === 'code' && authError && telegramCode.length === 6 && (
                        <button type="submit" className={styles.botLink}>Повторить</button>
                      )}
                    </div>
                  )}

                  {authMode === 'password' && (
                    <button type="submit" className={styles.submitBtn} disabled={isLoading}>
                      <span key={String(isLoading)} className={styles.actionLabel}>
                        {isLoading ? <>Проверяем… <LoaderCircle className={styles.spinner} size={19} /></>
                          : <>Войти <ArrowRight size={19} /></>}
                      </span>
                    </button>
                  )}
                </LoginFields>
              </AnimatePresence>
            </motion.form>
            <button
              type="button"
              className={styles.switchMode}
              disabled={isLoading}
              onClick={() => selectMode(authMode === 'code' ? 'password' : 'code')}
            >
              {authMode === 'code' && isLoading ? (
                <span role="status" className={styles.actionLabel}>
                  <LoaderCircle className={styles.spinner} size={16} /> Проверяем код…
                </span>
              ) : (
                <span key={authMode} className={styles.actionLabel}>
                  {authMode === 'code' ? <><Lock size={16} />Войти с паролем</>
                    : <><TelegramIcon size={18} />Войти через Telegram</>}
                </span>
              )}
            </button>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};
