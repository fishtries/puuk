import type { Playlist } from '../../types/track';
import type { User } from '../../types/user';

export function canEditPlaylist(playlist: Playlist, user?: User | null): boolean {
  if (!user) return false;
  return String(playlist.user_id) === String(user.id) || (user.role === 'admin' && !playlist.is_imported);
}
