import { useLayoutEffect, useRef, useState } from 'react';
import styles from './DockActionsMenu.module.css';

interface Props {
  anchor?: React.RefObject<HTMLButtonElement | null>;
  title: string;
  label: string;
  menuLabel: string;
  icon: React.ReactNode;
  pressed?: boolean;
  onPress?: () => void;
  children: React.ReactNode;
}

export function DockMenu({ anchor, title, label, menuLabel, icon, pressed, onPress, children }: Props) {
  const [open, setOpen] = useState(false);
  const ownAnchor = useRef<HTMLButtonElement>(null);
  const button = anchor ?? ownAnchor;
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const surface = menu.current;
    const trigger = button.current;
    if (!open || !surface || !trigger) return;

    surface.showPopover();
    // On compact screens the context-menu key can open this from the artwork.
    const origin = trigger.offsetWidth ? trigger : (trigger.closest('[data-expanded]') ?? trigger);
    const position = () => {
      const rect = origin.getBoundingClientRect();
      const above = rect.top - 12 - surface.offsetHeight;
      const below = rect.bottom + 12;
      const left = Math.min(rect.right - surface.offsetWidth, innerWidth - surface.offsetWidth - 8);
      surface.style.left = Math.max(8, left) + 'px';
      surface.style.top =
        Math.max(8, above >= 8 ? above : Math.min(below, innerHeight - surface.offsetHeight - 8)) + 'px';
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(surface);
    surface.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true });

    const dismiss = (e: Event) => {
      if (!surface.contains(e.target as Node) && !trigger.contains(e.target as Node)) setOpen(false);
    };
    const resize = () => setOpen(false);
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', resize);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', resize);
      observer.disconnect();
      if (surface.matches(':popover-open')) surface.hidePopover();
    };
  }, [button, open]);

  const close = () => {
    setOpen(false);
    const trigger = button.current;
    const focus = trigger?.offsetWidth
      ? trigger
      : trigger?.closest('[data-expanded]')?.querySelector<HTMLButtonElement>('button');
    focus?.focus({ preventScroll: true });
  };

  function handleKey(e: React.KeyboardEvent<HTMLDivElement>) {
    e.stopPropagation();
    if (e.key === 'Escape' || e.key === 'Tab') {
      if (e.key === 'Escape') e.preventDefault();
      close();
      return;
    }
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = {
      ArrowUp: (index + items.length - 1) % items.length,
      ArrowDown: (index + 1) % items.length,
      Home: 0,
      End: items.length - 1,
    }[e.key];
    if (next !== undefined) {
      e.preventDefault();
      items[next]?.focus();
    }
  }

  return (
    <>
      <button
        type="button"
        ref={button}
        className={styles.menuBtn}
        title={title}
        aria-label={label}
        aria-pressed={pressed}
        aria-haspopup={onPress ? undefined : 'menu'}
        aria-expanded={onPress ? undefined : open}
        onClick={onPress ?? (() => setOpen((value) => !value))}
      >
        {icon}
      </button>
      {open && (
        <div
          ref={menu}
          popover="manual"
          role="menu"
          aria-label={menuLabel}
          className={styles.menu}
          onKeyDown={handleKey}
          onClick={(e) => {
            if ((e.target as HTMLElement).closest('button:enabled')) close();
          }}
        >
          {children}
        </div>
      )}
    </>
  );
}
