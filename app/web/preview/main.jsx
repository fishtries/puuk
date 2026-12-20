import { Aurora } from './Aurora';
import night from '../../ios/puuk-ios/assets/curated/techno.jpg';
import focusArt from '../../ios/puuk-ios/assets/curated/liquid-dnb.jpg';
import road from '../../ios/puuk-ios/assets/curated/trap.jpg';
import { motion, useReducedMotion } from 'framer-motion';
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  House,
  Search,
  LibraryBig,
  Heart,
  Keyboard,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  Shuffle,
  Repeat,
  Repeat1,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ListMusic,
  ListStart,
  Ellipsis,
  MicVocal,
  Maximize2,
  X,
  ArrowUp,
  ArrowDown,
  AudioLines,
  Clock3,
} from 'lucide-react';
import { all, genres, tracks, lists, lines } from './catalog';
import { duration } from './audio';
import { randomOrder, usePreviewPlayer } from './usePreviewPlayer';
import '../src/styles/variables.css';
import './style.css';

const navigation = [
  ['Главная', House],
  ['Поиск', Search],
  ['Медиатека', LibraryBig],
];
const clock = (t) => Math.floor(t / 60) + ':' + String(Math.floor(t % 60)).padStart(2, '0');
function Cover({ id }) {
  return (
    <span
      className="cover"
      aria-hidden
      style={{ backgroundPosition: (id % 3) * 50 + '% ' + Math.floor(id / 3) * 50 + '%' }}
    />
  );
}
function TrackName({ id }) {
  return (
    <span className="meta">
      <b>{tracks[id].title}</b>
      <small>{tracks[id].artist}</small>
    </span>
  );
}
function Icon({ label, icon: IconComponent, active, filled, size = 20, ...rest }) {
  return (
    <button type="button" title={label} aria-label={label} aria-pressed={active} {...rest}>
      <IconComponent size={size} fill={filled ? 'currentColor' : 'none'} />
    </button>
  );
}
function Dialog({ title, close, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <section>
        <div className="heading">
          <h2>{title}</h2>
          <Icon icon={X} label="Закрыть" onClick={close} />
        </div>
        {children}
      </section>
    </dialog>
  );
}
function Slider({ label, max, value, change, step = 0.01, format }) {
  return (
    <input
      type="range"
      aria-label={label}
      aria-valuetext={format}
      min={0}
      max={max}
      value={value}
      step={step}
      style={{ '--fill': (value / max) * 100 + '%' }}
      onChange={(e) => change(Number(e.target.value))}
    />
  );
}
function Player({ p, full, setFull, panel, showPanel, like, open }) {
  const { playing, id, volume, time, repeat } = p;
  const end = duration(id);
  return (
    <footer>
      <div className="identity">
        <button
          className="song"
          onClick={() => setFull(!full)}
          aria-label={full ? 'Свернуть плеер' : 'Открыть плеер'}
        >
          <Cover id={id} />
          <TrackName id={id} />
        </button>
        {like(id)}
      </div>
      <div className="transport">
        <div className="buttons">
          <Icon
            icon={Shuffle}
            label="Перемешать"
            disabled={!p.shuffled && p.queue.length - p.index < 3}
            active={p.shuffled}
            onClick={p.shuffle}
          />
          <Icon icon={SkipBack} filled label="Предыдущий трек" onClick={p.previous} />
          <Icon
            className="play"
            size={22}
            icon={playing ? Pause : Play}
            filled
            label={playing ? 'Пауза' : 'Воспроизвести'}
            onClick={p.toggle}
          />
          <Icon
            icon={SkipForward}
            filled
            label="Следующий трек"
            disabled={p.index === p.queue.length - 1 && repeat !== 1}
            onClick={() => p.next()}
          />
          <Icon
            icon={repeat === 2 ? Repeat1 : Repeat}
            label={['Повтор выключен', 'Повтор всей очереди', 'Повтор трека'][repeat]}
            active={!!repeat}
            onClick={p.cycle}
          />
        </div>
        <div className="timeline">
          <span>{clock(time)}</span>
          <Slider label="Позиция" value={time} max={end} change={p.seek} format={clock(time)} />
          <span>{clock(end)}</span>
        </div>
      </div>
      <div className="tools">
        <button
          className="speed"
          aria-label="Скорость"
          aria-pressed={p.speed !== 1}
          onClick={() => open('Скорость')}
        >
          {Number(p.speed.toFixed(3))}×
        </button>
        <Icon
          icon={MicVocal}
          label="Текст"
          active={panel === 'Текст'}
          onClick={() => showPanel('Текст')}
        />
        <Icon
          icon={ListMusic}
          label="Очередь"
          active={panel === 'Очередь'}
          onClick={() => showPanel('Очередь')}
        />
        <div className="volume">
          <Icon
            icon={volume ? Volume2 : VolumeX}
            label={volume ? 'Выключить звук' : 'Включить звук'}
            onClick={p.mute}
          />
          <Slider
            label="Громкость"
            value={volume}
            max={1}
            change={p.setVolume}
            format={Math.round(volume * 100) + '%'}
          />
        </div>
        <Icon
          icon={full ? ChevronDown : Maximize2}
          label={full ? 'Свернуть' : 'Развернуть'}
          onClick={() => setFull(!full)}
        />
      </div>
    </footer>
  );
}
export function App() {
  const reduced = useReducedMotion();
  const slide = (distance) => ({
    initial: reduced ? false : { opacity: 0, x: distance },
    animate: { opacity: 1, x: 0 },
    transition: { type: 'spring', stiffness: 420, damping: 36 },
  });

  const { connect, ...p } = usePreviewPlayer();
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState('Главная');
  const [query, setQuery] = useState('');
  const [likes, setLikes] = useState([0, 3, 7, 2]);
  const [full, setFull] = useState(false);
  const [wideQuery] = useState(() => matchMedia('(min-width: 1600px)'));
  const [wide, setWide] = useState(wideQuery.matches);
  useEffect(() => {
    const update = () => setWide(wideQuery.matches);
    wideQuery.addEventListener('change', update);
    return () => wideQuery.removeEventListener('change', update);
  }, [wideQuery]);
  const expanded = wide && !full;
  const [panel, setPanel] = useState('');
  const [modal, open] = useState('');
  const [menu, setMenu] = useState(0);
  const [genre, setGenre] = useState(null);
  const [history, setHistory] = useState([]);
  const [focused, setFocused] = useState(false);
  const main = useRef(null),
    input = useRef(null),
    feed = useRef(null),
    shelf = useRef(null),
    closePanel = useRef(null);
  const lastFocus = useRef(null);
  const positions = useRef({});
  const current = p.id;
  const home = page === 'Главная',
    search = page === 'Поиск';
  const playlist = lists.find(([name]) => name === page);
  const results = all.filter((id) =>
    [tracks[id].artist, tracks[id].title].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
  );
  function navigate(name, focusSearch = false) {
    positions.current[page] = [main.current.scrollTop, feed.current?.scrollTop ?? 0];
    setPage(name);
    setFull(false);
    if (window.innerWidth < 1050) setPanel('');
    requestAnimationFrame(() => {
      const [top, right] = positions.current[name] ?? [0, 0];
      main.current.scrollTop = top;
      if (feed.current) feed.current.scrollTop = right;
      if (name === 'Поиск' && (focusSearch || search)) input.current.focus();
      else main.current.focus({ preventScroll: true });
    });
  }
  function showPanel(name) {
    if (name && panel !== name) {
      lastFocus.current = document.activeElement;
      setPanel(name);
      requestAnimationFrame(() => closePanel.current?.focus({ preventScroll: true }));
    } else {
      setPanel('');
      lastFocus.current?.focus({ preventScroll: true });
    }
  }
  useEffect(() => {
    function hotkey(e) {
      if (modal || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === 'Escape') {
        if (panel) showPanel('');
        else if (full) setFull(false);
        else if (search && query) setQuery('');
        else if (search) navigate('Главная');
        return;
      }
      if (e.target.tagName === 'INPUT') return;
      if (e.key === '/') {
        e.preventDefault();
        navigate('Поиск', true);
      }
      if (e.code === 'Space' && !e.target.closest('button')) {
        e.preventDefault();
        if (!e.repeat) p.toggle();
      }
    }
    window.addEventListener('keydown', hotkey);
    return () => window.removeEventListener('keydown', hotkey);
  });
  const activeLine = Math.min(lines.length - 1, Math.floor((p.time / duration(0)) * lines.length));
  useEffect(() => {
    if (panel === 'Текст') document.querySelector('.lyrics .now')?.scrollIntoView({ block: 'center' });
  }, [activeLine, panel, current, full]);
  function toggleLike(id) {
    setLikes((prev) => (prev.includes(id) ? prev.filter((i) => i !== id) : [id, ...prev]));
  }
  function like(id) {
    const liked = likes.includes(id);
    return (
      <Icon
        icon={Heart}
        label={(liked ? 'Убрать из избранного' : 'В избранное') + ' · ' + tracks[id].title}
        active={liked}
        filled={liked}
        onClick={() => toggleLike(id)}
      />
    );
  }
  function more(id) {
    return (
      <Icon
        icon={Ellipsis}
        label={'Действия · ' + tracks[id].title}
        onClick={() => {
          setMenu(id);
          open('Действия');
        }}
      />
    );
  }
  function row(ids, i, queued = false) {
    const id = ids[i];
    return (
      <div className="row" key={i + '-' + id}>
        <button
          className="song"
          onClick={() => {
            if (search && query.trim() && !queued)
              setHistory((prev) =>
                [query.trim(), ...prev.filter((s) => s !== query.trim())].slice(0, 5),
              );
            p.start(ids, i, queued);
          }}
        >
          <Cover id={id} />
          <TrackName id={id} />
        </button>
        {queued ? (
          <>
            <Icon
              icon={ArrowUp}
              size={17}
              disabled={i === p.index + 1}
              label="Выше"
              onClick={() => p.move(i, i - 1)}
            />
            <Icon
              icon={ArrowDown}
              size={17}
              disabled={i === ids.length - 1}
              label="Ниже"
              onClick={() => p.move(i, i + 1)}
            />
            <Icon icon={X} size={17} label="Удалить из очереди" onClick={() => p.remove(i)} />
          </>
        ) : (
          <>
            {like(id)}
            <time>{clock(duration(id))}</time>
            {more(id)}
          </>
        )}
      </div>
    );
  }
  function startWave(selected) {
    let order = randomOrder(selected?.[2] ?? all);
    if (order[0] === current) order.push(order.shift());
    p.start(order, 0, false, selected?.[0] ?? 'Для вас');
  }
  function collection(ids) {
    return ids.length ? (
      <div>{ids.map((_, i) => row(ids, i))}</div>
    ) : (
      <p>
        {search
          ? 'Ничего не найдено. Попробуйте другое название или имя артиста.'
          : 'Нажмите на сердечко у трека, чтобы добавить его сюда.'}
      </p>
    );
  }
  const selectedName = genre?.[0] ?? 'Для вас';
  const waveActive = p.source === selectedName;
  const wavePlaying = waveActive && p.playing;
  function selectGenre(g) {
    setGenre(g);
    if (p.source && p.playing && g !== genre) startWave(g);
  }
  const suggestions = [6, 7, 8, 5, 4, 3];
  const upcoming = p.queue.slice(p.index + 1);
  const links = (
    <>
      {[['Избранное', likes], ...lists].map(([name, ids]) => (
        <button
          key={name}
          aria-current={page === name ? 'page' : undefined}
          onClick={() => navigate(name)}
        >
          {name === 'Избранное' ? <span className="favorite" /> : <Cover id={ids[0]} />}
          {name}
        </button>
      ))}
    </>
  );
  return (
    <div className={'app' + (full ? ' full' : '') + (panel ? ' split' : '')}>
      <audio
        ref={connect}
        onLoadStart={() => setLoading(true)}
        onWaiting={() => setLoading(true)}
        onCanPlay={() => setLoading(false)}
        onError={() => setLoading(false)}
      />
      <aside>
        <div className="brand">
          <AudioLines size={33} strokeWidth={3} />
          Puuk
        </div>
        <nav>
          {navigation.map(([name, Symbol]) => (
            <button
              key={name}
              aria-current={name === page ? 'page' : undefined}
              onClick={() => navigate(name)}
            >
              <Symbol />
              {name}
            </button>
          ))}
        </nav>
        <button
          className="find"
          aria-label="Искать треки и исполнителей"
          onClick={() => navigate('Поиск', true)}
        >
          <Search size={18} />
          Треки и исполнители<kbd>/</kbd>
        </button>
        <Icon
          icon={Heart}
          className="favorites-link"
          label="Избранное"
          active={page === 'Избранное'}
          onClick={() => navigate('Избранное')}
        />
        <button
          className="keys"
          title="Горячие клавиши"
          aria-label="Горячие клавиши"
          onClick={() => open('Клавиши')}
        >
          <Keyboard />
        </button>
      </aside>
      <main ref={main} tabIndex={-1}>
        <div className={home ? 'content front' : 'content'}>
          <header>
            <h1>{page}</h1>
          </header>
          {home ? (
            <>
              <section className="wave" aria-label="Моя волна">
                <Aurora name={selectedName} playing={p.playing} loading={loading} />
                <button
                  className="launch"
                  aria-label={
                    (wavePlaying ? 'Приостановить' : 'Слушать') + ' · Моя волна · ' + selectedName
                  }
                  onClick={() => (waveActive ? p.toggle() : startWave(genre))}
                >
                  <span>
                    {wavePlaying ? <Pause fill="currentColor" /> : <Play fill="currentColor" />}
                  </span>
                  Моя волна
                </button>
                {waveActive && (
                  <button className="refresh" onClick={() => startWave(genre)}>
                    <Shuffle size={16} />
                    Обновить волну
                  </button>
                )}
                <div className="filters">
                  <button aria-pressed={!genre} onClick={() => selectGenre(null)}>
                    <AudioLines size={17} />
                    Для вас
                  </button>
                  {genres.map((g) => (
                    <button key={g[0]} aria-pressed={genre === g} onClick={() => selectGenre(g)}>
                      <img src={g[1]} alt="" />
                      {g[0]}
                    </button>
                  ))}
                </div>
              </section>
              <section className="feed" ref={feed} aria-label="Подборки">
                <h2>Подборки</h2>
                <div className="mixes">
                  {lists.map(([name, ids], i) => (
                    <button key={name} aria-label={'Слушать · ' + name} onClick={() => p.start(ids)}>
                      <img src={[night, focusArt, road][i]} alt="" />
                      <strong>{name}</strong>
                      <span>
                        <Play size={16} fill="currentColor" />
                      </span>
                    </button>
                  ))}
                </div>
                <div className="heading">
                  <h2>Недавно слушали</h2>
                  <div className="arrows">
                    {[-1, 1].map((dir) => (
                      <Icon
                        key={dir}
                        icon={dir < 0 ? ChevronLeft : ChevronRight}
                        label={dir < 0 ? 'Назад' : 'Вперёд'}
                        onClick={() => {
                          const el = shelf.current;
                          const atEnd =
                            dir > 0
                              ? el.scrollLeft + el.clientWidth >= el.scrollWidth - 2
                              : el.scrollLeft < 2;
                          el.scrollTo({
                            left: atEnd
                              ? dir > 0
                                ? 0
                                : el.scrollWidth
                              : el.scrollLeft + dir * el.clientWidth,
                          });
                        }}
                      />
                    ))}
                  </div>
                </div>
                <div className="shelf" ref={shelf}>
                  {p.recent.map((id, i) => (
                    <button key={id} onClick={() => p.start(p.recent, i)}>
                      <Cover id={id} />
                      <TrackName id={id} />
                    </button>
                  ))}
                </div>
                <div className="heading">
                  <h2>Вам понравится</h2>
                  <Icon
                    label="Слушать подборку"
                    icon={Play}
                    size={16}
                    filled
                    onClick={() => p.start(suggestions)}
                  />
                </div>
                <div className="picks">{suggestions.map((_, i) => row(suggestions, i))}</div>
              </section>
            </>
          ) : search ? (
            <>
              <div className="search">
                <Search />
                <input
                  type="search"
                  ref={input}
                  onFocus={() => setFocused(true)}
                  onBlur={(e) => {
                    if (!e.relatedTarget?.closest('.content')) setFocused(false);
                  }}
                  placeholder="Название трека или исполнитель"
                  aria-label="Поиск музыки"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {(query || focused) && (
                  <button
                    onClick={() => {
                      setQuery('');
                      setFocused(false);
                    }}
                  >
                    Отмена
                  </button>
                )}
              </div>
              {query.trim() ? (
                collection(results)
              ) : focused ? (
                <>
                  {history.length > 0 && (
                    <>
                      <h2>Недавние запросы</h2>
                      {history.map((s) => (
                        <button className="history" key={s} onClick={() => setQuery(s)}>
                          <Clock3 size={18} />
                          {s}
                        </button>
                      ))}
                    </>
                  )}
                  <h2>Недавно слушали</h2>
                  {collection(p.recent)}
                </>
              ) : (
                <>
                  <h2>Жанровые миксы</h2>
                  <div className="genres">
                    {genres.map((g) => (
                      <button
                        key={g[0]}
                        onClick={() => {
                          setGenre(g);
                          startWave(g);
                        }}
                      >
                        <img src={g[1]} alt="" />
                        <b>{g[0]}</b>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </>
          ) : page === 'Медиатека' ? (
            <>
              <div className="collections">{links}</div>
              <h2>Все треки</h2>
              {collection(all)}
            </>
          ) : (
            <>
              <button className="back" onClick={() => navigate('Медиатека')}>
                <ChevronLeft />
                Медиатека
              </button>
              {collection(playlist?.[1] ?? likes)}
            </>
          )}
        </div>
      </main>
      {full && (
        <div className="stage">
          <div className="ambient">
            <Cover id={current} />
          </div>
          <Icon
            className="collapse"
            icon={ChevronDown}
            label="Свернуть плеер"
            onClick={() => setFull(false)}
          />
          <motion.div {...slide(-18)} className="artwork">
            <Cover id={current} />
            <div className="row">
              <TrackName id={current} />
              {like(current)}
              {more(current)}
            </div>
          </motion.div>
        </div>
      )}
      {panel && (
        <motion.section {...slide(26)} className="panel" aria-label={panel}>
          <div className="heading">
            <h2>{expanded ? 'Сейчас играет' : panel}</h2>
            <button ref={closePanel} aria-label="Закрыть панель" onClick={() => showPanel('')}>
              <X size={20} />
            </button>
          </div>
          {expanded ? (
            <div className="current">
              <button
                className="large-cover"
                onClick={() => setFull(true)}
                aria-label="Развернуть обложку"
              >
                <Cover id={current} />
              </button>
              <div className="row">
                <TrackName id={current} />
                {like(current)}
                {more(current)}
              </div>
              <div className="modes">
                {['Очередь', 'Текст'].map((mode) => (
                  <button key={mode} aria-pressed={mode === panel} onClick={() => setPanel(mode)}>
                    {mode === 'Очередь' ? <ListMusic size={17} /> : <MicVocal size={17} />}
                    {mode}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="row">
              <button
                className="song"
                onClick={() => {
                  setFull(true);
                  showPanel('');
                }}
              >
                <Cover id={current} />
                <TrackName id={current} />
              </button>
              {like(current)}
              {more(current)}
            </div>
          )}
          <div className="panel-content">
            {panel === 'Очередь' ? (
              <>
                <h3>Далее · {upcoming.length}</h3>
                {upcoming.length ? (
                  upcoming.map((_, i) => row(p.queue, p.index + 1 + i, true))
                ) : (
                  <p>В очереди пока пусто. Выберите «Играть следующим» в меню трека.</p>
                )}
              </>
            ) : current === 0 ? (
              <div className="lyrics">
                {lines.map((line, i) => (
                  <button
                    key={line}
                    className={activeLine === i ? 'now' : ''}
                    onClick={() => {
                      p.seek((i * duration(0)) / lines.length);
                      if (!p.playing) p.toggle();
                    }}
                  >
                    {line}
                  </button>
                ))}
              </div>
            ) : (
              <p>У этого трека нет текста. Синхронизацию можно попробовать на треке «Красный свет».</p>
            )}
          </div>
        </motion.section>
      )}
      <Player {...{ p, full, setFull, panel, showPanel, like, open }} />
      {modal && (
        <Dialog title={modal === 'Действия' ? tracks[menu].title : modal} close={() => open('')}>
          {modal === 'Действия' ? (
            <>
              <button
                onClick={() => {
                  p.enqueue(menu);
                  open('');
                }}
              >
                <ListStart />
                Играть следующим
              </button>
              <button
                onClick={() => {
                  toggleLike(menu);
                  open('');
                }}
              >
                <Heart />
                {likes.includes(menu) ? 'Убрать из избранного' : 'В избранное'}
              </button>
              <button
                onClick={() => {
                  setQuery(tracks[menu].artist);
                  open('');
                  navigate('Поиск');
                }}
              >
                <Search />
                Найти исполнителя
              </button>
            </>
          ) : modal === 'Скорость' ? (
            <>
              <output>{Number(p.speed.toFixed(3))}×</output>
              <input
                type="range"
                aria-label="Скорость воспроизведения"
                min="0.75"
                max="1.5"
                step="0.005"
                value={p.speed}
                onChange={(e) => p.setSpeed(Number(e.target.value))}
                style={{ '--fill': ((p.speed - 0.75) / 0.75) * 100 + '%' }}
              />
              <div className="presets">
                {[0.75, 1, 1.25, 1.5].map((n) => (
                  <button key={n} aria-pressed={p.speed === n} onClick={() => p.setSpeed(n)}>
                    {n}×
                  </button>
                ))}
              </div>
              <p>Высота звука меняется вместе с темпом. Следующий трек начнётся на скорости 1×.</p>
            </>
          ) : (
            <>
              <p>Пробел — воспроизведение и пауза</p>
              <p>/ — открыть поиск</p>
              <p>Esc — закрыть панель или свернуть плеер</p>
            </>
          )}
        </Dialog>
      )}
      {p.notice && (
        <div className="notice" role="status">
          {p.notice.text}
          {p.notice.undo && <button onClick={p.notice.undo}>Отменить</button>}
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById('root')).render(<App />);
