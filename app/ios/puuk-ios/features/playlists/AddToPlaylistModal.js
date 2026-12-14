import { useTranslation } from '../../shared/localization/useLanguage';
import React, { useState, useEffect, useRef } from 'react';
import {
  Modal,
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  FlatList,
  ActivityIndicator,
  Alert,
  DeviceEventEmitter,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { SafeAreaView } from 'react-native-safe-area-context';
import { authFetch, getAuthSessionGeneration } from '../../shared/api/api';
import { getTrackId } from '../../shared/domain/trackAdapter';
import PlaylistPreviewMenu from '../../shared/components/PlaylistPreviewMenu';

export default function AddToPlaylistModal({ visible, track, onClose, onAdded, currentUser }) {
  const translate = useTranslation();
  const posting = useRef(false);
  const [playlists, setPlaylists] = useState([]);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    setIsLoading(true);
    setPlaylists([]);
    (async () => {
      try {
        const response = await authFetch('/api/playlists');
        if (!response.ok) throw new Error();
        const list = await response.json();
        if (active) setPlaylists(currentUser ? list.filter(playlist =>
          String(playlist.user_id) === String(currentUser.id) ||
          (currentUser.role === 'admin' && !playlist.is_imported)) : list);
      } catch {
        if (active) Alert.alert(translate('error'), translate('playlistLoadFailed'));
      } finally {
        if (active) setIsLoading(false);
      }
    })();
    return () => { active = false; };
  }, [visible, currentUser, translate]);

  const handleAddToPlaylist = async (playlist) => {
    const trackId = getTrackId(track);
    if (trackId === null) {
      Alert.alert(translate('error'), translate('invalidTrack'));
      return;
    }
    if (posting.current) return;
    posting.current = true;
    const generation = getAuthSessionGeneration();
    try {
      const response = await authFetch(`/api/playlists/${playlist.id}/tracks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ track_id: trackId }),
      });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (generation !== getAuthSessionGeneration()) return;
      if (data.status === 'already_exists') {
        Alert.alert(translate('notice'), translate('trackAlreadyInPlaylist'));
      } else if (data.status === 'added') {
        const updated = () => DeviceEventEmitter.emit('PUUK_PLAYLIST_CHANGED', playlist.id);
        updated();
        if (onAdded && data.playlist_entry_id != null) {
          onAdded('trackAdded', async () => {
            const result = await authFetch(`/api/playlists/${playlist.id}/entries/${data.playlist_entry_id}`, { method: 'DELETE' });
            if (!result.ok) throw new Error();
            updated();
          });
        } else Alert.alert(translate('success'), translate('trackAdded'));
      } else {
        throw new Error();
      }
      onClose();
    } catch (e) {
      Alert.alert(translate('error'), translate('addTrackFailed'));
    } finally {
      posting.current = false;
    }
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent={true}
      onRequestClose={onClose}
    >
      <View style={styles.overlay}>
        <View style={styles.container}>
          <View style={styles.header}>
            <Text style={styles.title}>{translate('addToPlaylist')}</Text>
            <TouchableOpacity onPress={onClose}>
              <Ionicons name="close" size={24} color="#fff" />
            </TouchableOpacity>
          </View>

          {isLoading ? (
            <ActivityIndicator color="#6C3AED" style={{ marginTop: 20 }} />
          ) : (
            <FlatList
              data={playlists}
              keyExtractor={(item) => item.id.toString()}
              contentContainerStyle={styles.list}
              renderItem={({ item }) => (
                <PlaylistPreviewMenu
                  playlist={item}
                  previewArtwork={item.coverArt}
                  actions={[{ id: 'add', title: translate('addToPlaylist'), image: 'plus' }]}
                  onSelect={(action) => action === 'add' && handleAddToPlaylist(item)}
                  style={styles.playlistRow}
                  onPress={() => handleAddToPlaylist(item)}
                >
                  <Ionicons
                    name="list"
                    size={24}
                    color="#8e8e93"
                    style={{ marginRight: 12 }}
                  />
                  <Text style={styles.playlistName}>{item.name}</Text>
                </PlaylistPreviewMenu>
              )}
              ListEmptyComponent={
                <Text style={styles.emptyText}>{translate('noPlaylists')}</Text>
              }
            />
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'flex-end',
  },
  container: {
    backgroundColor: '#1c1c1e',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    height: '60%',
    padding: 20,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 20,
  },
  title: {
    fontSize: 20,
    fontWeight: 'bold',
    color: '#fff',
  },
  list: {
    paddingBottom: 20,
  },
  playlistRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#333',
  },
  playlistName: {
    fontSize: 16,
    color: '#fff',
  },
  emptyText: {
    color: '#8e8e93',
    textAlign: 'center',
    marginTop: 20,
  },
});
