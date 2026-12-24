import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { fetchAuthorizedBlobUrl } from '../../api/media';

interface AuthorizedImageProps {
  src: string;
  alt?: string;
  className?: string;
  loading?: 'lazy' | 'eager';
  draggable?: boolean;
  onError?: () => void;
}

export function AuthorizedImage({
  src,
  alt = '',
  className,
  loading,
  draggable,
  onError,
}: AuthorizedImageProps) {
  const ref = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState<{ source: string; url: string } | null>(null);
  const failed = useEffectEvent(() => onError?.());
  useEffect(() => {
    if (!src) return;
    let cancelled = false;
    function fetchArt() {
      void fetchAuthorizedBlobUrl(src)
        .then((url) => {
          if (!cancelled) setLoaded({ source: src, url });
        })
        .catch(() => {
          if (!cancelled) failed();
        });
    }
    // Native lazy loading only defers decoding a blob. Defer the authenticated
    // request as well for offscreen rows and the hidden catalog tabs.
    let observer: IntersectionObserver | undefined;
    if (loading === 'lazy' && ref.current && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          if (cancelled || !entries.some((entry) => entry.isIntersecting)) return;
          observer?.disconnect();
          fetchArt();
        },
        { rootMargin: '280px' },
      );
      observer.observe(ref.current);
    } else fetchArt();
    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [src, loading]);

  const url = loaded?.source === src ? loaded.url : undefined;
  if (!src || (!url && loading !== 'lazy')) return null;
  return (
    <img
      ref={ref}
      src={url}
      alt={alt}
      className={className}
      style={url ? undefined : { opacity: 0 }}
      draggable={draggable}
      onError={onError}
    />
  );
}
