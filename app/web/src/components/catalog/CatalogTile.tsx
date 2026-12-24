import { useState, type ReactNode } from 'react';
import { History, LoaderCircle, Music2, Pause, Play } from 'lucide-react';
import { usePlayerStore } from '../../store/usePlayerStore';
import { AuthorizedImage } from '../common/AuthorizedImage';
import { type CatalogItem, playItem } from './catalogItems';
import styles from './CatalogTile.module.css';

export function CatalogCover({ item, className = '' }: { item: CatalogItem; className?: string }) {
  const [failed, setFailed] = useState('');
  return (
    <span className={styles.cover + ' ' + className} aria-hidden>
      {item.kind === 'history' ? <History /> : <Music2 />}
      {item.image ? (
        <img src={item.image} alt="" draggable={false} />
      ) : (
        item.coverUrl &&
        failed !== item.coverUrl && (
          <AuthorizedImage
            src={item.coverUrl}
            alt=""
            draggable={false}
            loading="lazy"
            onError={() => setFailed(item.coverUrl!)}
          />
        )
      )}
    </span>
  );
}

export function CatalogTile({
  item,
  open,
  children,
}: {
  item: CatalogItem;
  open: (item: CatalogItem) => void;
  children?: ReactNode;
}) {
  const [pending, setPending] = useState(false);
  const playing = usePlayerStore((s) => s.sourceKey === item.key && s.status === 'playing');
  const action = (playing ? 'Пауза' : 'Слушать') + ' · ' + item.name;
  return (
    <div className={styles.tile}>
      <button type="button" className={styles.main} onClick={() => open(item)}>
        <CatalogCover item={item} />
        <b title={item.name}>{item.name}</b>
        <small title={item.subtitle}>{item.subtitle || '\u00a0'}</small>
      </button>
      {item.kind !== 'artist' && item.kind !== 'tracks' && (
        <button
          type="button"
          className={styles.play}
          aria-label={action}
          title={action}
          disabled={pending}
          aria-busy={pending}
          onClick={async () => {
            setPending(true);
            try {
              await playItem(item);
            } finally {
              setPending(false);
            }
          }}
        >
          {pending ? (
            <LoaderCircle size={18} />
          ) : playing ? (
            <Pause size={16} fill="currentColor" />
          ) : (
            <Play size={16} fill="currentColor" />
          )}
        </button>
      )}
      {children && <div className={styles.actions}>{children}</div>}
    </div>
  );
}
