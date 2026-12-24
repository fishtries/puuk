import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { usePlayerStore } from '../../store/usePlayerStore';
import { getCoverUrl } from '../../api/tracks';
import { AuthorizedImage } from '../common/AuthorizedImage';
import styles from './AmbientBackground.module.css';

export function AmbientBackground() {
  const cover = usePlayerStore((s) => getCoverUrl(s.currentTrack));
  const playing = usePlayerStore((s) => s.status === 'playing');
  const reduced = useReducedMotion();

  return (
    <div className={styles.ambient} data-playing={playing} aria-hidden>
      <AnimatePresence initial={false}>
        {cover && (
          <motion.div
            key={cover}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduced ? 0 : 0.65 }}
          >
            <AuthorizedImage src={cover} alt="" draggable={false} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
