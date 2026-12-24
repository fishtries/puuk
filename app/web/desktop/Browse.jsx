import React, { useRef, useState } from 'react';
import {
  ArrowDownAZ,
  Check,
  ChevronRight,
  Clock3,
  History,
  Pause,
  Play,
  Plus,
  Search,
  Shuffle,
  X,
} from 'lucide-react';
import { all, tracks } from '../preview/catalog';
import { randomOrder } from '../preview/usePreviewPlayer';
import { albums, artistPage, artistsOf, countLabel, historyList, likedList, mixes, moods } from './data';
import { Cover, Dialog, Icon, Segments, Tile, TrackList } from './ui';
import { SpeedControl } from './Player';
import './browse.css';

const normalize = (value) => value.trim().toLowerCase().replaceAll('ё', 'е');
const matches = (text, key) => normalize(text).includes(key);
const findTracks = (key) => all.filter((id) => matches(tracks[id].title + ' ' + tracks[id].artist, key));
const artists = [...new Set(all.flatMap(artistsOf))].map(artistPage);

function SearchField({ placeholder, input, value, change, ...props }) {
  return (
    <div className="search-field">
      <Search size={19} aria-hidden />
      <input
        ref={input}
        type="search"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(e) => change(e.target.value)}
        {...props}
      />
      {value && (
        <Icon
          label="Очистить"
          icon={X}
          size={16}
          onClick={() => {
            change('');
            input.current.focus();
          }}
        />
      )}
    </div>
  );
}

function Tiles({ items, p, actions }) {
  return (
    <div className="tiles">
      {items.map((item) => (
        <Tile key={item.key} {...{ item, p, actions }} />
      ))}
    </div>
  );
}

export function SearchPage({ p, actions, lists, input }) {
  const [value, setValue] = useState('');
  const [focused, focus] = useState(false);
  const [history, setHistory] = useState([]);
  const key = normalize(value);
  const results = findTracks(key);
  const collections = [...mixes, ...lists, ...albums].filter((item) => matches(item.name, key));
  const people = artists.filter((item) => matches(item.name, key));
  function remember() {
    if (key)
      setHistory((prev) => [value.trim(), ...prev.filter((q) => normalize(q) !== key)].slice(0, 5));
  }
  function cancel() {
    setValue('');
    input.current.blur();
    focus(false);
  }
  function submit(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (value) setValue('');
      else cancel();
    }
    if (e.key === 'Enter' && key) {
      remember();
      e.currentTarget.blur();
    }
  }
  const searchActions = {
    ...actions,
    openPage: (item) => {
      remember();
      actions.openPage(item);
    },
  };
  return (
    <section className="browser search-page">
      <div className="page-title">
        <h1>поиск</h1>
        <SearchField
          placeholder="Треки, исполнители и плейлисты"
          value={value}
          input={input}
          change={setValue}
          onFocus={() => focus(true)}
          onBlur={(e) => {
            if (!e.relatedTarget?.closest('.search-page')) focus(false);
          }}
          onKeyDown={submit}
        />
        {(value || focused) && (
          <button className="link" onClick={cancel}>
            Отмена
          </button>
        )}
      </div>
      {key ? (
        <div className="results">
          {people.length > 0 && (
            <section>
              <h2>{people.length === 1 ? 'лучшее совпадение' : 'исполнители'}</h2>
              <div className="quick-links">
                {people.map((item) => (
                  <button
                    className="shortcut artist"
                    key={item.key}
                    onClick={() => searchActions.openPage(item)}
                  >
                    <Cover id={item.ids[0]} />
                    <span className="meta">
                      <b>{item.name}</b>
                      <small>исполнитель</small>
                    </span>
                    <ChevronRight size={19} />
                  </button>
                ))}
              </div>
            </section>
          )}
          {!!results.length && (
            <section>
              <h2>треки</h2>
              <TrackList ids={results} p={p} actions={actions} onSelect={remember} />
            </section>
          )}
          {!!collections.length && (
            <section>
              <h2>альбомы и плейлисты</h2>
              <Tiles p={p} actions={searchActions} items={collections} />
            </section>
          )}
          {!(people.length + collections.length + results.length) && (
            <p className="empty">Ничего не найдено. Попробуйте другое название или имя исполнителя.</p>
          )}
        </div>
      ) : focused ? (
        <div className="recent-search">
          {history.length > 0 && (
            <section>
              <div className="heading">
                <h2>недавние запросы</h2>
                <button className="link" onClick={() => setHistory([])}>
                  Очистить
                </button>
              </div>
              {history.map((text) => (
                <button
                  key={text}
                  className="past-query"
                  onClick={() => {
                    setValue(text);
                    input.current.focus();
                  }}
                >
                  <Clock3 size={17} />
                  {text}
                </button>
              ))}
            </section>
          )}
          <section>
            <h2>недавние треки</h2>
            <TrackList ids={p.recent.slice(0, 5)} {...{ p, actions }} />
          </section>
        </div>
      ) : (
        <>
          <h2>жанровые миксы</h2>
          <div className="genres">
            {moods.map((g) => (
              <button
                key={g.key}
                onClick={() => actions.openPage(mixes.find((item) => item.key === 'mix-' + g.key))}
              >
                <img src={g.portrait} alt="" />
                <b>{g.name}</b>
              </button>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

const filters = [
  ['all', 'Все'],
  ['playlist', 'Плейлисты'],
  ['album', 'Альбомы'],
];
export function Library({ p, actions, lists }) {
  const [filter, setFilter] = useState('all');
  const [sorted, sort] = useState(false);
  const [value, change] = useState('');
  const input = useRef(null);
  const key = normalize(value);
  const items = (
    key || filter === 'all' ? [...lists, ...albums] : filter === 'album' ? albums : lists
  ).filter((item) => matches([item.name, item.artist].join(' '), key));
  if (sorted) items.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  const results = key ? findTracks(key) : [];
  return (
    <section className="browser library">
      <div className="page-title">
        <h1>медиатека</h1>
        <SearchField
          placeholder="Поиск в медиатеке"
          {...{ input, value, change }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && value) {
              e.preventDefault();
              change('');
            }
          }}
        />
        <button className="add-list" onClick={() => actions.dialog({ type: 'create' })}>
          <Plus size={20} />
          Новый плейлист
        </button>
      </div>
      {!key && (
        <div className="quick-links">
          {[likedList, historyList].map((item) => (
            <button className="shortcut" key={item.key} onClick={() => actions.openPage(item)}>
              {item === likedList ? (
                <Cover image={item.image} />
              ) : (
                <span className="history-art">
                  <History />
                </span>
              )}
              <span className="meta">
                <b>{item.name}</b>
                <small>{countLabel(item === likedList ? actions.likes.length : p.recent.length)}</small>
              </span>
              <ChevronRight size={18} />
            </button>
          ))}
        </div>
      )}
      <div className="heading library-heading">
        <h2>{key ? 'результаты' : 'сохранённое'}</h2>
        {!key && <Segments label="Тип коллекции" options={filters} value={filter} change={setFilter} />}
        <Icon label="По названию" icon={ArrowDownAZ} active={sorted} onClick={() => sort(!sorted)} />
      </div>
      <Tiles {...{ p, actions, items }} />
      {results.length > 0 && (
        <>
          <h2>треки</h2>
          <TrackList ids={results} {...{ p, actions }} />
        </>
      )}
      {!items.length && !results.length && <p className="empty">В медиатеке ничего не найдено.</p>}
    </section>
  );
}

export function Detail({ p, item, actions, lists }) {
  const { key, image, name, type, artist } = item;
  const ids =
    key === 'likes'
      ? actions.likes
      : key === 'history'
        ? p.recent
        : (lists.find((list) => list.key === key)?.ids ?? item.ids);
  const active = p.source === key;
  function start(shuffle = false) {
    if (!shuffle && active) p.toggle();
    else p.start(shuffle ? randomOrder(ids) : ids, 0, false, key);
  }
  return (
    <section className="browser detail">
      <div className="collection-info">
        <div className="album-cover">
          <div aria-hidden>
            <Cover id={ids[0]} image={image} />
          </div>
          <Cover id={ids[0]} image={image} />
        </div>
        <h1>{name}</h1>
        {artist && (
          <button className="link" onClick={() => actions.onArtist(ids[0])}>
            {artist}
          </button>
        )}
        <p>
          {type && type + ' · '}
          {countLabel(ids.length)}
        </p>
        <div className="album-buttons">
          <button className="primary" disabled={!ids.length} onClick={() => start()}>
            {active && p.playing ? (
              <>
                <Pause size={17} fill="currentColor" />
                Пауза
              </>
            ) : (
              <>
                <Play size={17} fill="currentColor" />
                Играть
              </>
            )}
          </button>
          <Icon label="Перемешать" icon={Shuffle} disabled={ids.length < 2} onClick={() => start(true)} />
        </div>
      </div>
      <div className="track-block">
        <h2>треки</h2>
        {ids.length ? (
          <TrackList {...{ ids, p, actions }} source={key} numbered={!!artist} />
        ) : (
          <p className="empty">
            {key === 'likes'
              ? 'Нажмите на сердце рядом с треком, чтобы добавить его в избранное.'
              : 'Нажмите «Добавить в плейлист» в меню трека.'}
          </p>
        )}
      </div>
    </section>
  );
}

const titles = {
  keys: 'Горячие клавиши',
  view: 'Оформление',
  playlist: 'Добавить в плейлист',
  create: 'Новый плейлист',
  speed: 'Скорость',
  artists: 'Выберите исполнителя',
};
const keys = [
  ['Пауза и воспроизведение', 'Пробел'],
  ['Перемотка на 5 секунд', '←  →'],
  ['Предыдущий и следующий трек', 'Shift + ←  →'],
  ['Громкость', '↓  ↑'],
  ['Выключить звук', 'M'],
  ['Поиск', '/'],
  ['Очередь', 'Q'],
  ['Текст песни', 'L'],
  ['Развернуть плеер', 'F'],
  ['Меню трека', 'Shift + F10'],
  ['Закрыть или вернуться', 'Esc'],
];
const accents = [
  ['Персиковый', '#ffdab9'],
  ['Розовый', '#ff93b5'],
  ['Сиреневый', '#bfabff'],
  ['Голубой', '#93c8ff'],
  ['Мятный', '#8ce8ce'],
  ['Белый', '#ffffff'],
];
const layouts = [
  [false, 'Волна сверху'],
  [true, 'Волна слева'],
];

const controlStyles = [
  ['pills', 'Пилюли'],
  ['classic', 'Классический'],
];

export function Dialogs({
  p,
  actions,
  modal,
  lists,
  setLists,
  split,
  setSplit,
  accent,
  setAccent,
  controls,
  setControls,
}) {
  const { type, id } = modal;
  const close = () => actions.dialog(null);
  const [name, setName] = useState('');
  function add(target) {
    setLists(lists.map((list) => (list === target ? { ...list, ids: [...list.ids, id] } : list)));
    close();
    p.setNotice({ text: 'Трек добавлен в «' + target.name + '»' });
  }
  function create(e) {
    e.preventDefault();
    if (!name.trim()) return;
    const item = {
      name: name.trim(),
      key: 'list-' + lists.length,
      ids: id == null ? [] : [id],
      type: 'плейлист',
    };
    setLists([item, ...lists]);
    close();
    p.setNotice({ text: 'Создан плейлист «' + item.name + '»' });
  }
  return (
    <Dialog title={titles[type]} close={close}>
      {type === 'speed' && <SpeedControl p={p} />}
      {type === 'keys' &&
        keys.map(([label, key]) => (
          <div key={key} className="key-row">
            {label}
            <kbd>{key}</kbd>
          </div>
        ))}
      {type === 'view' && (
        <>
          <h3>Главная</h3>
          <div className="layouts">
            {layouts.map(([choice, label]) => (
              <button key={label} aria-pressed={choice === split} onClick={() => setSplit(choice)}>
                <span className={choice ? 'mini-split' : 'mini-wide'} aria-hidden>
                  <span />
                  <i />
                  <i />
                  <i />
                </span>
                {label}
              </button>
            ))}
          </div>
          <p className="layout-limit">
            Волна слева появится, когда для главной будет доступно 940 пикселей по ширине.
          </p>
          <h3>Стиль плеера</h3>
          <Segments label="Стиль плеера" options={controlStyles} value={controls} change={setControls} />
          <h3>Акцентный цвет</h3>
          <div className="swatches">
            {accents.map(([label, color]) => (
              <button
                key={color}
                title={label}
                aria-label={label}
                aria-pressed={accent === color}
                onClick={() => setAccent(color)}
                style={{ backgroundColor: color }}
              >
                {accent === color && <Check size={18} />}
              </button>
            ))}
          </div>
          <button className="primary done" onClick={close}>
            Готово
          </button>
        </>
      )}
      {type === 'artists' &&
        modal.names.map((person) => (
          <button
            className="list-option"
            key={person}
            onClick={() => {
              close();
              actions.openPage(artistPage(person));
            }}
          >
            {person}
            <ChevronRight size={18} />
          </button>
        ))}
      {type === 'playlist' && (
        <>
          {lists.map((list) => (
            <button
              className="list-option"
              key={list.key}
              disabled={list.ids.includes(id)}
              onClick={() => add(list)}
            >
              <Cover id={list.ids[0]} image={list.image} />
              <b>{list.name}</b>
              {list.ids.includes(id) ? <Check size={17} /> : <Plus size={17} />}
            </button>
          ))}
          <button className="list-option link" onClick={() => actions.dialog({ type: 'create', id })}>
            <Plus size={19} />
            Новый плейлист
          </button>
        </>
      )}
      {type === 'create' && (
        <form onSubmit={create}>
          <input
            className="list-name"
            placeholder="Название плейлиста"
            aria-label="Название плейлиста"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={72}
          />
          <button className="primary done" type="submit" disabled={!name.trim()}>
            Создать
          </button>
        </form>
      )}
    </Dialog>
  );
}
