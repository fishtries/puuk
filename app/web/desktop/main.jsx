import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { motion, MotionConfig } from 'framer-motion';
import { ChevronLeft, House, Keyboard, Layers2, Search, SlidersHorizontal } from 'lucide-react';
import { useDesktopPlayer } from './useDesktopPlayer';
import { duration } from '../preview/audio';
import favicon from '../public/favicon.svg?inline';
import '../src/styles/variables.css';
import './style.css';
import { Home } from './Home';
import { TrackMenu } from './TrackMenu';
import { Player, Panel, Stage } from './Player';
import { albums, artistPage, artistsOf, initialLists } from './data';
import { Icon } from './ui';
import { SearchPage, Library, Detail, Dialogs } from './Browse';

const tabs = [
  ['home', 'Главная', House],
  ['search', 'Поиск', Search],
  ['library', 'Медиатека', Layers2],
];
function useSetting(key, initial) {
  const [value, setValue] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? initial;
    } catch {
      return initial;
    }
  });
  function change(next) {
    setValue(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* Keep local-file previews usable without persistent storage. */
    }
  }
  return [value, change];
}

function Header({ tab, navigate, actions, canGoBack, back }) {
  return (
    <header>
      <div className="brand-group">
        <button className="brand" aria-label="puuk · на главную" onClick={() => navigate('home')}>
          puuk
        </button>
        {canGoBack && <Icon icon={ChevronLeft} label="Назад" onClick={back} />}
      </div>
      <nav aria-label="Музыка">
        {tabs.map(([key, name, Symbol]) => (
          <button key={key} aria-current={key === tab ? 'page' : undefined} onClick={() => navigate(key)}>
            {key === tab && (
              <motion.span
                aria-hidden
                className="tab-material"
                layoutId="tab"
                transition={{ type: 'spring', stiffness: 480, damping: 40 }}
              />
            )}
            <Symbol
              size={19}
              aria-hidden
              fill={key === 'home' && key === tab ? 'currentColor' : 'none'}
            />
            {name}
          </button>
        ))}
      </nav>
      <div className="header-tools">
        <Icon
          icon={Keyboard}
          size={22}
          className="hotkeys"
          label="Горячие клавиши"
          onClick={() => actions.dialog({ type: 'keys' })}
        />
        <Icon
          icon={SlidersHorizontal}
          size={19}
          label="Оформление"
          onClick={() => actions.dialog({ type: 'view' })}
        />
      </div>
    </header>
  );
}

export function App() {
  const { connect, ...p } = useDesktopPlayer();
  const [loading, setLoading] = useState(false);
  const [likes, setLikes] = useState([0, 7, 2, 4]);
  const [lists, setLists] = useState(initialLists);
  const [modal, dialog] = useState(null);
  const [menu, setMenu] = useState(null);
  const [split, setSplit] = useSetting('puuk.desktop.split', false);
  const [controls, setControls] = useSetting('puuk.desktop.controls', 'pills');
  const [accent, setAccent] = useSetting('puuk.desktop.accent', '#ffdab9');
  const [tab, setTab] = useState('home');
  const [stack, setStack] = useState([]);
  const [mode, setMode] = useState(null);
  const [full, setFull] = useState(false);
  const keyboardFocus = useRef(false);
  const screen = useRef(null);
  const input = useRef(null);
  const closeRef = useRef(null);
  const page = stack.at(-1);
  const comeBack = useRef(null);
  const panelOrigin = useRef(null);

  function focusPage() {
    requestAnimationFrame(() => screen.current?.focus({ preventScroll: true }));
  }
  function navigate(key, focusSearch = false) {
    setStack([]);
    setFull(false);
    if (innerWidth <= 978) setMode(null);
    if (key === tab && !page) {
      screen.current
        .querySelectorAll('.page:not([hidden]), .feed')
        .forEach((n) => n.scrollTo({ top: 0 }));
    }
    if (key === 'search' && (focusSearch || tab === 'search'))
      requestAnimationFrame(() => input.current?.select());
    else focusPage();
    setTab(key);
  }
  function openPage(item) {
    setFull(false);
    if (innerWidth <= 978) setMode(null);
    setStack((prev) => [...prev, { item, trigger: document.activeElement }]);
    focusPage();
  }
  function back() {
    setStack((prev) => prev.slice(0, -1));
    requestAnimationFrame(() => {
      if (page.trigger?.offsetWidth) page.trigger.focus({ preventScroll: true });
      else screen.current.focus({ preventScroll: true });
    });
  }
  function toggleLike(id) {
    setLikes((prev) => (prev.includes(id) ? prev.filter((n) => n !== id) : [id, ...prev]));
  }
  function onArtist(id) {
    const names = artistsOf(id);
    if (names.length > 1) dialog({ type: 'artists', names });
    else openPage(artistPage(names[0]));
  }
  const actions = {
    likes,
    toggleLike,
    dialog,
    openPage,
    onArtist,
    openMenu: (next) => {
      setMenu((old) => (old?.anchor === next.anchor && next.x == null ? null : next));
    },
  };
  function onPanel(next) {
    if (next === mode || !next) {
      setMode(null);
      if (panelOrigin.current?.offsetWidth) panelOrigin.current.focus({ preventScroll: true });
      else focusPage();
      return;
    }
    if (!mode) panelOrigin.current = document.activeElement;
    setMode(next);
    if (!mode) requestAnimationFrame(() => closeRef.current?.focus({ preventScroll: true }));
  }
  function onFull() {
    if (!full) comeBack.current = document.activeElement;
    setFull(!full);
    requestAnimationFrame(() => {
      const origin = comeBack.current;
      const target = full && origin?.offsetWidth ? origin : document.querySelector('.maximize');
      target?.focus({ preventScroll: true });
    });
  }

  useEffect(() => {
    function hotkey(e) {
      if (modal || menu || e.defaultPrevented || e.altKey) return;
      if (e.ctrlKey || e.metaKey) {
        if (e.code === 'KeyK') {
          e.preventDefault();
          navigate('search', true);
        }
        return;
      }
      const field = e.target.closest('input');
      if (e.key === 'Escape') {
        if (mode) onPanel(null);
        else if (full) onFull();
        else if (page) back();
        else if (field) field.blur();
        else if (tab !== 'home') navigate('home');
        return;
      }
      if (field && field.type !== 'range') return;
      if (field?.classList.contains('range') && e.code.startsWith('Arrow') && !e.shiftKey) return;
      if (e.key === '/' || e.code === 'Slash') {
        e.preventDefault();
        navigate('search', true);
        return;
      }
      if (
        e.code === 'Space' &&
        e.target.closest('button') &&
        e.target.matches(':focus-visible') &&
        keyboardFocus.current
      )
        return;
      const keys = {
        Space: p.toggle,
        KeyM: p.mute,
        KeyQ: () => onPanel('queue'),
        KeyL: () => onPanel('lyrics'),
        KeyF: onFull,
        ArrowLeft: () => (e.shiftKey ? p.previous() : p.seek(Math.max(0, p.time - 5))),
        ArrowRight: () => {
          if (!e.shiftKey) p.seek(Math.min(duration(p.id), p.time + 5));
          else if (p.index < p.queue.length - 1 || p.repeat === 1) p.next();
        },
        ArrowUp: () => p.setVolume(Math.min(1, p.volume + 0.05)),
        ArrowDown: () => p.setVolume(Math.max(0, p.volume - 0.05)),
      };
      if (keys[e.code]) {
        e.preventDefault();
        if (!e.repeat || e.code.startsWith('Arrow')) keys[e.code]();
      }
    }
    window.addEventListener('keydown', hotkey);
    return () => window.removeEventListener('keydown', hotkey);
  });
  const shared = { p, actions, lists };
  const player = { p, actions, full, mode, onFull, onPanel };
  return (
    <div
      className={'desktop' + (full ? ' full' : '')}
      data-controls={controls}
      style={{ '--accent': accent }}
      onPointerDownCapture={() => (keyboardFocus.current = false)}
      onKeyDownCapture={(e) => {
        if (e.key === 'Tab') keyboardFocus.current = true;
      }}
    >
      <audio
        ref={connect}
        onWaiting={() => setLoading(true)}
        onCanPlay={() => setLoading(false)}
        onError={() => {
          setLoading(false);
          p.setNotice({ text: 'Не удалось загрузить трек. Попробуйте ещё раз.' });
        }}
      />
      <div className="workspace">
        <main ref={screen} tabIndex={-1} hidden={full}>
          <Header {...{ tab, navigate, actions, back }} canGoBack={!!page} />
          <div className="page" hidden={tab !== 'home' || !!page}>
            <Home {...{ p, actions, loading, split }} />
          </div>
          <div className="page" hidden={tab !== 'search' || !!page}>
            <SearchPage {...shared} input={input} />
          </div>
          <div className="page" hidden={tab !== 'library' || !!page}>
            <Library {...shared} />
          </div>
          {stack.map(({ item }, i) => (
            <div className="page" key={i} hidden={i !== stack.length - 1}>
              <Detail item={item} {...shared} />
            </div>
          ))}
        </main>
        {full && <Stage {...player} />}
        {mode && !full && <div className="panel-shade" aria-hidden onClick={() => onPanel(null)} />}
        {mode && <Panel {...player} closeRef={closeRef} />}
      </div>
      <Player {...player} />
      <TrackMenu
        menu={menu}
        close={() => setMenu(null)}
        p={p}
        liked={likes.includes(menu?.id)}
        toggleLike={toggleLike}
        onPlaylist={(id) => dialog({ type: 'playlist', id })}
        onArtist={onArtist}
        onAlbum={(id) => openPage(albums[id])}
      />
      {modal && (
        <Dialogs
          {...shared}
          {...{ modal, setLists, split, setSplit, accent, setAccent, controls, setControls }}
        />
      )}
      {p.notice && (
        <div className="toast" role="status">
          {p.notice.text}
          {p.notice.undo && <button onClick={p.notice.undo}>Отменить</button>}
        </div>
      )}
    </div>
  );
}

document.querySelector('link[rel="icon"]').href = favicon;
createRoot(document.getElementById('root')).render(
  <MotionConfig reducedMotion="user">
    <App />
  </MotionConfig>,
);
