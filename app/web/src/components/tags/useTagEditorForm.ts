import React, { useEffect, useState } from 'react';
import {
  Track,
  MetadataSearchResultDTO,
  LyricsSearchResultDTO,
} from '../../types/track';
import {
  getCoverUrl,
  updateTrackMetadata,
  searchMetadata,
  searchOnlineLyrics,
  resyncTrack,
  deleteTrack,
  fetchTrack,
  replaceTrackAudio,
} from '../../api/tracks';
import { useQueryClient } from '@tanstack/react-query';
import { usePlayerStore } from '../../store/usePlayerStore';
import { ApiRequestError } from '../../api/client';
import { toast } from 'sonner';
import { metadataFields, trackFields, trackPatch, type CoverEdit, type TagDraft } from './trackEdit';

export type EditorTab = 'tags' | 'cover' | 'lyrics' | 'specs' | 'replace';

const AUDIO_EXTENSIONS = new Set(['.mp3', '.flac', '.m4a', '.mp4', '.ogg', '.opus', '.wav', '.aac']);
const MAX_AUDIO_SIZE_BYTES = 500 * 1024 * 1024;

const TRACK_LISTS = [
  'tracks', 'albums', 'album', 'album-tracks', 'favorites', 'history',
  'playlists', 'playlist', 'search', 'recommendations', 'artist', 'genre-mix',
];

export function useTagEditorForm(initialTrack: Track, onClose: () => void, initialTab: EditorTab = 'tags') {
  const queryClient = useQueryClient();
  const updateTrackInStore = usePlayerStore((state) => state.updateTrackInStore);
  const replaceTrackInStore = usePlayerStore((state) => state.replaceTrackInStore);
  const purgeTrackFromQueue = usePlayerStore((state) => state.purgeTrackFromQueue);

  const [currentTrackData, setCurrentTrackData] = useState<Track>(initialTrack);
  const [activeTab, setActiveTab] = useState<EditorTab>(initialTab);

  // Only explicit edits override details that may arrive after typing starts.
  const [draft, setDraft] = useState<TagDraft>({});
  const original = trackFields(currentTrackData);
  const fields = { ...original, ...draft };
  const setField = (key: keyof TagDraft, value: string) => {
    setDraft(previous => ({ ...previous, [key]: value }));
  };
  const setLyrics = (value: string) => setField('lyrics', value);
  const resetArtist = () => {
    setDraft(({ artist: _artist, ...other }) => other);
    setErrorMessage(null);
  };

  const [cover, setCover] = useState<CoverEdit>({ action: 'keep' });
  const coverPreviewUrl = cover.action === 'replace'
    ? ('url' in cover ? cover.url : cover.dataUrl)
    : getCoverUrl(currentTrackData);
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  // Online Search
  const [metadataQuery, setMetadataQuery] = useState(
    `${initialTrack.artist} ${initialTrack.title}`.trim()
  );
  const [isSearchingMetadata, setIsSearchingMetadata] = useState(false);
  const [metadataResults, setMetadataResults] = useState<MetadataSearchResultDTO[]>([]);

  const [lyricsQuery, setLyricsQuery] = useState(
    `${initialTrack.artist} ${initialTrack.title}`.trim()
  );
  const [isSearchingLyrics, setIsSearchingLyrics] = useState(false);
  const [lyricsResults, setLyricsResults] = useState<LyricsSearchResultDTO[]>([]);

  // Mutation & Processing State
  const [isSaving, setIsSaving] = useState(false);
  const [isResyncing, setIsResyncing] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isDeleteConfirmOpen, setIsDeleteConfirmOpen] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Replace Audio State
  const [replaceSourceMode, setReplaceSourceMode] = useState<'file' | 'link'>('file');
  const [replaceFile, setReplaceFile] = useState<File | null>(null);
  const [replaceUrl, setReplaceUrl] = useState('');
  const [replaceKeepMetadata, setReplaceKeepMetadata] = useState(true);
  const [isReplacing, setIsReplacing] = useState(false);
  const [isDraggingAudio, setIsDraggingAudio] = useState(false);

  const replaceAbortRef = React.useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      replaceAbortRef.current?.abort();
    };
  }, []);

  // While the delete confirmation is up, Escape must close only the dialog.
  // Capture-phase listener fires before ConfirmDeleteModal (document) and the
  // editor shell (window), so stopPropagation keeps the editor itself open.
  useEffect(() => {
    if (!isDeleteConfirmOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setIsDeleteConfirmOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isDeleteConfirmOpen]);

  // File Upload Helper
  const processImageFile = (file: File) => {
    if (!file.type.startsWith('image/')) {
      setErrorMessage('Файл должен быть изображением (JPEG, PNG, WebP)');
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
      const dataUrl = e.target?.result as string;
      if (dataUrl) {
        setCover({ action: 'replace', dataUrl, mime: file.type });
        setErrorMessage(null);
      }
    };
    reader.onerror = () => {
      setErrorMessage('Не удалось прочитать файл изображения');
    };
    reader.readAsDataURL(file);
  };

  const handleFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      processImageFile(file);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault();
    setIsDraggingOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      processImageFile(file);
    }
  };

  // Online Metadata Search
  const handleSearchMetadata = async () => {
    if (!metadataQuery.trim()) return;
    setIsSearchingMetadata(true);
    setErrorMessage(null);
    try {
      const results = await searchMetadata(metadataQuery.trim());
      setMetadataResults(results);
      if (results.length === 0) {
        setErrorMessage('По запросу ничего не найдено');
      }
    } catch (err: unknown) {
      const msg = err instanceof ApiRequestError ? err.message : 'Не удалось выполнить поиск в интернете';
      setErrorMessage(msg);
    } finally {
      setIsSearchingMetadata(false);
    }
  };

  const applyMetadataResult = (item: MetadataSearchResultDTO) => {
    setDraft(previous => ({ ...previous, ...metadataFields(item) }));
    if (item.cover_url) setCover({ action: 'replace', url: item.cover_url });
    const query = [item.artist, item.title].filter(Boolean).join(' ').trim();
    if (query) {
      setLyricsQuery(query);
      setLyricsResults([]);
    }
    setMetadataResults([]);
  };

  // Online Lyrics Search
  const handleSearchLyrics = async () => {
    if (!lyricsQuery.trim()) return;
    setIsSearchingLyrics(true);
    setErrorMessage(null);
    try {
      const results = await searchOnlineLyrics(lyricsQuery.trim());
      setLyricsResults(results);
      if (results.length === 0) {
        setErrorMessage('Тексты в LRCLIB не найдены');
      }
    } catch (err: unknown) {
      const msg = err instanceof ApiRequestError ? err.message : 'Не удалось найти текст песни';
      setErrorMessage(msg);
    } finally {
      setIsSearchingLyrics(false);
    }
  };

  const applyLyricsResult = (item: LyricsSearchResultDTO) => {
    const chosen =
      item.synced_lyrics || item.syncedLyrics || item.plain_lyrics || item.plainLyrics || '';
    if (chosen) {
      setLyrics(chosen);
    }
    setLyricsResults([]);
  };

  useEffect(() => {
    let cancelled = false;
    fetchTrack(initialTrack.id)
      .then(fresh => {
        if (!cancelled && fresh.id === initialTrack.id) {
          setCurrentTrackData(previous => previous === initialTrack ? fresh : previous);
        }
      })
      .catch(() => {}); // A sparse list entry still supports a partial edit.
    return () => { cancelled = true; };
  }, [initialTrack]);

  const invalidateTrackLists = () => {
    for (const key of TRACK_LISTS) void queryClient.invalidateQueries({ queryKey: [key] });
  };

  const applyTrack = (fresh: Track, replacedAudio = false) => {
    setCurrentTrackData(fresh);
    setDraft({});
    setCover({ action: 'keep' });
    if (replacedAudio) replaceTrackInStore(fresh.id, fresh);
    else updateTrackInStore(fresh.id, fresh);
    queryClient.setQueryData(['track', fresh.id], fresh);
    invalidateTrackLists();
  };

  // Resync from Disk
  const handleResync = async () => {
    setIsResyncing(true);
    setErrorMessage(null);
    try {
      const refreshed = await resyncTrack(currentTrackData.id);
      applyTrack(refreshed);
    } catch (err: unknown) {
      const msg = err instanceof ApiRequestError ? err.message : 'Не удалось повторно просканировать файл';
      setErrorMessage(msg);
    } finally {
      setIsResyncing(false);
    }
  };

  const handleSave = async () => {
    const payload = trackPatch(original, draft, cover);
    const changes = Object.keys(payload).length;
    if (!changes) {
      onClose();
      return;
    }
    if (payload.artist !== undefined) {
      if ((currentTrackData.artists?.length ?? 0) > 1) {
        setActiveTab('tags');
        setErrorMessage('У трека несколько исполнителей. Верните исходный состав, чтобы сохранить теги.');
        return;
      }
      if (changes > 1) {
        setActiveTab('tags');
        setErrorMessage('Верните имя исполнителя и сохраните остальные правки. Имя можно изменить отдельно.');
        return;
      }
    }

    setIsSaving(true);
    setErrorMessage(null);
    try {
      const updated = await updateTrackMetadata(currentTrackData.id, payload);
      applyTrack(updated);
      onClose();
    } catch (err: unknown) {
      if (err instanceof ApiRequestError && err.status === 409) {
        setErrorMessage('Конфликт изменений. Правки остались в редакторе. Проверьте данные трека.');
      } else {
        setErrorMessage(err instanceof ApiRequestError ? err.message : 'Не удалось сохранить теги');
      }
    } finally {
      setIsSaving(false);
    }
  };

  // Replace Audio Handlers
  const selectReplaceAudioFile = (file: File) => {
    const ext = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')).toLowerCase() : '';
    if (!file.type.startsWith('audio/') && !AUDIO_EXTENSIONS.has(ext)) {
      setErrorMessage('Выберите аудиофайл (MP3, FLAC, M4A, OGG, Opus, WAV, AAC)');
      return;
    }
    if (file.size === 0) {
      setErrorMessage('Выбранный файл пуст');
      return;
    }
    if (file.size > MAX_AUDIO_SIZE_BYTES) {
      setErrorMessage('Файл слишком большой (максимум 500 МБ)');
      return;
    }
    setReplaceFile(file);
    setErrorMessage(null);
  };

  const handleAudioFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) selectReplaceAudioFile(file);
    e.target.value = '';
  };

  const handleAudioDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingAudio(false);
    const file = e.dataTransfer.files?.[0];
    if (file) selectReplaceAudioFile(file);
  };

  const handleReplaceAudio = async () => {
    if (replaceSourceMode === 'file' && !replaceFile) {
      setErrorMessage('Выберите аудиофайл для замены');
      return;
    }
    if (replaceSourceMode === 'link' && !replaceUrl.trim()) {
      setErrorMessage('Вставьте ссылку на трек или аудиофайл');
      return;
    }
    replaceAbortRef.current?.abort();
    const controller = new AbortController();
    replaceAbortRef.current = controller;

    setIsReplacing(true);
    setErrorMessage(null);
    try {
      const updated = await replaceTrackAudio(currentTrackData.id, {
        ...(replaceSourceMode === 'file' ? { file: replaceFile! } : { url: replaceUrl.trim() }),
        metadataMode: replaceKeepMetadata ? 'keep' : 'from_audio',
        signal: controller.signal,
      });
      applyTrack(updated, true);
      setReplaceFile(null);
      setReplaceUrl('');
      toast.success('Трек успешно заменён');
      onClose();
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      const msg = err instanceof ApiRequestError ? err.message : 'Не удалось заменить трек';
      setErrorMessage(msg);
    } finally {
      if (replaceAbortRef.current === controller) {
        replaceAbortRef.current = null;
      }
      setIsReplacing(false);
    }
  };

  // Delete Track from Library (irreversible: removes Qdrant vector, audio file, DB row)
  const handleDelete = async () => {
    setIsDeleting(true);
    setErrorMessage(null);
    try {
      const result = await deleteTrack(currentTrackData.id);
      purgeTrackFromQueue(currentTrackData.id);
      queryClient.removeQueries({ queryKey: ['track', currentTrackData.id] });
      invalidateTrackLists();
      toast.success(result.file_deleted ? 'Трек и файл удалены из библиотеки' : 'Трек удалён из библиотеки (файл на диске не найден)');
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof ApiRequestError ? err.message : 'Не удалось удалить трек';
      setErrorMessage(msg);
      setIsDeleteConfirmOpen(false);
    } finally {
      setIsDeleting(false);
    }
  };

  return {
    // data
    currentTrackData,
    activeTab,
    setActiveTab,
    fields, setField, resetArtist,
    lyrics: fields.lyrics, setLyrics,
    coverAction: cover.action, coverPreviewUrl, setCover,
    isDraggingOver, setIsDraggingOver,
    handleFileInputChange,
    handleDrop,
    // search state + handlers
    metadataQuery, setMetadataQuery,
    isSearchingMetadata,
    metadataResults,
    handleSearchMetadata,
    applyMetadataResult,
    lyricsQuery, setLyricsQuery,
    isSearchingLyrics,
    lyricsResults,
    handleSearchLyrics,
    applyLyricsResult,
    // save / resync / delete
    isSaving,
    isResyncing,
    errorMessage,
    handleResync,
    handleSave,
    isDeleting,
    isDeleteConfirmOpen,
    setIsDeleteConfirmOpen,
    handleDelete,
    // replace audio
    replaceSourceMode,
    setReplaceSourceMode,
    replaceFile,
    setReplaceFile,
    replaceUrl,
    setReplaceUrl,
    replaceKeepMetadata,
    setReplaceKeepMetadata,
    isReplacing,
    isDraggingAudio,
    setIsDraggingAudio,
    handleAudioFileInputChange,
    handleAudioDrop,
    handleReplaceAudio,
  };
}

export type TagEditorFormApi = ReturnType<typeof useTagEditorForm>;
