import React, { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Lock, ArrowRight, ArrowUpRight, Eye, EyeOff } from 'lucide-react';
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

export const LoginModal: React.FC<{ mandatory?: boolean; onCancelDestination?: () => void }> = ({
  mandatory = false,
  onCancelDestination,
}) => {
  const isLoginOpen = usePlayerStore((state) => state.isLoginOpen);
  const setIsLoginOpen = usePlayerStore((state) => state.setIsLoginOpen);

  const [authMode, setAuthMode] = useState<'code' | 'password'>('code');
  const [telegramCode, setTelegramCode] = useState('');
  const [username, setUsername] = useState('');
  const [visible,setVisible]=useState(false);
  const [password, setPassword] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const { login, loginWithTelegramCode, isLoading, error: authError } = useAuthStore();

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

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    try {
      if (authMode === 'code') {
        if (telegramCode.length!==6) {
          setLocalError('Введите все шесть цифр кода');
          return;
        }
        await loginWithTelegramCode(telegramCode.trim());
      } else {
        if (!username.trim() || !password) {
          setLocalError('Заполните имя пользователя и пароль');
          return;
        }
        await login({ username: username.trim(), password });
      }
      handleClose();
    } catch {
      // Handled by store
    }
  };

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
            initial={{ opacity: 0, scale: 0.95, y: 16 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 16 }}
            transition={{ duration: 0.22, ease: [0.23, 1, 0.32, 1] }}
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

            <form onSubmit={handleSubmit} className={styles.form}>
              {authMode === 'code' ? (
                <div className={styles.fieldGroup} key="telegram">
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
                  <label className={styles.digits}>
                    <input type="text" id="puuk-code" aria-label="Одноразовый код" autoComplete="one-time-code" inputMode="numeric"
                      aria-describedby="puuk-code-help" value={telegramCode}
                      onChange={e=>{setTelegramCode(e.target.value.replace(/\D/g,'').slice(0,6));setLocalError(null)}}
                      onClick={e=>{const el=e.currentTarget;el.setSelectionRange(el.value.length,el.value.length)}}
                      autoFocus/>
                    {Array.from({length:6},(_,i)=><span key={i} aria-hidden="true" data-active={i===Math.min(5,telegramCode.length)}>{telegramCode[i]}</span>)}
                  </label>
                </div>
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
                      autoFocus
                    />
                  </div>
                  <div className={styles.fieldGroup}>
                    <label className={styles.label} htmlFor="puuk-password">
                      Пароль
                    </label>
                    <div className={styles.secret}>
                    <input
                      type={visible?'text':'password'}
                      id="puuk-password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className={styles.input}
                    />
                    <button type="button" aria-label={visible?'Скрыть пароль':'Показать пароль'} onClick={()=>setVisible(!visible)}>{visible?<EyeOff size={19}/>:<Eye size={19}/>}</button>
                    </div>
                  </div>
                </>
              )}

              {(localError || authError) && (
                <div role="alert" className={styles.errorAlert}>
                  {localError || authError}
                </div>
              )}

              <button type="submit" className={styles.submitBtn} disabled={isLoading}>
                <span>{isLoading ? 'Проверяем…' : 'Войти'}</span><ArrowRight size={19}/>
              </button>
            </form>
            <button type="button" className={styles.switchMode} disabled={isLoading}
              onClick={()=>selectMode(authMode==='code'?'password':'code')}>
              {authMode==='code'? <><Lock size={16}/>Войти с паролем</>:<><TelegramIcon size={18} />Войти через Telegram</>}
            </button>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};
