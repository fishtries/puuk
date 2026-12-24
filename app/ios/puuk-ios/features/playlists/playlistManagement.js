import { Alert } from 'react-native';
import { authFetch, SERVER_URL } from '../../shared/api/api';
import { removeCachedCatalog } from '../../shared/api/apiCache';
import { removePinnedCollection } from '../library/pinnedCollections';

export const playlistManagementActions = [
  { id: 'edit', label: 'editPlaylist', image: 'pencil' },
  { id: 'delete', label: 'deletePlaylist', image: 'trash', attributes: { destructive: true } },
];

export function canManagePlaylist(playlist, user) {
  return playlist?.user_id != null && user?.id != null && (
    String(playlist.user_id) === String(user.id) ||
    (user.role === 'admin' && !playlist.is_imported)
  );
}

export function playlistPath(id) {
  return '/api/playlists/' + encodeURIComponent(String(id));
}

export function invalidatePlaylistCatalog(userId) {
  return removeCachedCatalog('playlists', { userId, serverUrl: SERVER_URL }).catch(() => {});
}

export function confirmDeletePlaylist(playlist, { translate, userId, onDeleted }) {
  Alert.alert(
    translate('deletePlaylistQuestion'),
    translate('deletePlaylistPrompt', { name: playlist.name }),
    [
      { text: translate('cancel'), style: 'cancel' },
      {
        text: translate('delete'),
        style: 'destructive',
        onPress: async () => {
          try {
            const response = await authFetch(playlistPath(playlist.id), { method: 'DELETE' });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            await invalidatePlaylistCatalog(userId);
            await removePinnedCollection(
              { serverUrl: SERVER_URL, userId },
              `playlist-${playlist.id}`,
            ).catch(() => {});
            onDeleted();
          } catch {
            Alert.alert(translate('error'), translate('deletePlaylistFailed'));
          }
        },
      },
    ],
  );
}
