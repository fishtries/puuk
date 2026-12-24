import { useEffect, useEffectEvent, useRef } from 'react';
import { usePlayerStore } from '../store/usePlayerStore';

export function useHotkeys(onOpenSearch: () => void, back: () => void) {
  const keyboardFocus = useRef(false);
  const handleKeyDown = useEffectEvent((e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.isComposing) return;
    const state = usePlayerStore.getState();
    if (e.key === 'Tab') keyboardFocus.current = true;
    const target = e.target instanceof HTMLElement ? e.target : document.body;
    const field = target.closest('input,textarea,select,[contenteditable=true]');
    // Dialogs, popovers and menus have their own navigation and Escape handlers.
    if (
      document.querySelector(
        'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], :popover-open',
      )
    )
      return;
    if (e.ctrlKey || e.metaKey) {
      if (e.code === 'KeyK') {
        e.preventDefault();
        onOpenSearch();
      }
      return;
    }
    if (e.key === 'Escape') {
      if (state.isDebugOpen) state.setIsDebugOpen(false);
      else if (state.isLoginOpen) state.setIsLoginOpen(false);
      else if (field && !(field instanceof HTMLInputElement && field.type === 'range')) target.blur();
      else if (state.isRightPanelOpen) state.setIsRightPanelOpen(false);
      else if (state.isFullscreen) state.setIsFullscreen(false);
      else back();
      return;
    }
    if (
      field &&
      (!(field instanceof HTMLInputElement) || field.type !== 'range' || e.key.startsWith('Arrow'))
    )
      return;

    switch (e.code) {
      case 'Space':
        if (target.closest('button, [role="button"]') && keyboardFocus.current) return;
        if (!e.repeat) state.togglePlay();
        break;
      case 'ArrowLeft':
        if (e.shiftKey) state.previousTrack();
        else state.seek(Math.max(0, state.currentTime - 5));
        break;
      case 'ArrowRight':
        if (e.shiftKey) state.nextTrack();
        else state.seek(Math.min(state.duration, state.currentTime + 5));
        break;
      case 'ArrowUp':
        state.setVolume(state.volume + 0.05);
        break;
      case 'ArrowDown':
        state.setVolume(state.volume - 0.05);
        break;
      case 'KeyM':
        state.toggleMute();
        break;
      case 'KeyQ':
        state.toggleRightPanel('queue');
        break;
      case 'KeyL':
        state.toggleRightPanel('lyrics');
        break;
      case 'KeyF':
        if (state.currentTrack) state.setIsFullscreen(!state.isFullscreen);
        break;
      case 'Slash':
        onOpenSearch();
        break;
      case 'Backquote':
        state.setIsDebugOpen(!state.isDebugOpen);
        break;
      default:
        return;
    }
    e.preventDefault();
  });
  useEffect(() => {
    const pointer = () => {
      keyboardFocus.current = false;
    };
    window.addEventListener('pointerdown', pointer, true);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('pointerdown', pointer, true);
    };
  }, []);
}
