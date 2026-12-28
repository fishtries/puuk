import React from 'react';
import { MetadataSearchCard } from './MetadataSearchCard';
import type { TagEditorFormApi } from './useTagEditorForm';
import styles from './TagEditorModal.module.css';

type FieldKey = Exclude<keyof TagEditorFormApi['fields'], 'lyrics' | 'comment'>;

interface TagsTabProps {
  form: TagEditorFormApi;
}

const FIELD_DEFS: Array<{ key: FieldKey; label: string; placeholder: string }> = [
  { key: 'title', label: 'Название трека', placeholder: 'Название' },
  { key: 'artist', label: 'Исполнитель', placeholder: 'Исполнитель трека' },
  { key: 'album', label: 'Альбом', placeholder: 'Название альбома' },
  { key: 'album_artist', label: 'Исполнитель альбома', placeholder: 'Исполнитель альбома' },
  { key: 'year', label: 'Год', placeholder: '2024' },
  { key: 'genre', label: 'Жанр', placeholder: 'Электроника, поп, рок…' },
  { key: 'track_number', label: 'Номер трека / позиция', placeholder: '1 или 1/12' },
  { key: 'disc_number', label: 'Номер диска', placeholder: '1 или 1/2' },
];

export const TagsTab: React.FC<TagsTabProps> = ({ form }) => (
  <>
    <MetadataSearchCard
      query={form.metadataQuery}
      onQueryChange={form.setMetadataQuery}
      isSearching={form.isSearchingMetadata}
      results={form.metadataResults}
      onSearch={form.handleSearchMetadata}
      onApply={form.applyMetadataResult}
    />

    <div className={styles.formGrid}>
      {FIELD_DEFS.map(({ key, label, placeholder }) => (
        <div key={key} className={styles.fieldGroup}>
          <label className={styles.label} htmlFor={`track-editor-${key}`}>{label}</label>
          <input
            id={`track-editor-${key}`}
            type="text"
            className={styles.input}
            value={form.fields[key]}
            readOnly={key === 'album_artist' || (key === 'artist' && (form.currentTrackData.artists?.length ?? 0) > 1)}
            onChange={(e) => key !== 'album_artist' && form.setField(key, e.target.value)}
            placeholder={placeholder}
          />
          {key === 'album_artist' && (
            <span className={styles.autoGenreHint}>Меняется в редакторе альбома</span>
          )}
          {key === 'artist' && form.fields.artist !== (form.currentTrackData.artist || '') ? (
            <button className={styles.restoreArtist} type="button" onClick={form.resetArtist}>
              Вернуть исходное имя
            </button>
          ) : key === 'artist' && (
            <span className={styles.autoGenreHint}>
              {(form.currentTrackData.artists?.length ?? 0) > 1
                ? 'Поиск тегов сохраняет состав исполнителей'
                : 'Имя меняется отдельно. Поиск его не заменяет.'}
            </span>
          )}
          {key === 'genre' && !form.fields.genre.trim() && form.currentTrackData.auto_genres && form.currentTrackData.auto_genres.length > 0 && (
            <div className={styles.autoGenreHint}>
              <span className={styles.autoGenreLabel}>Определено автоматически:</span>{' '}
              <span className={styles.autoGenreValues}>
                {form.currentTrackData.auto_genres.map((g) => g.name).join(', ')}
              </span>
            </div>
          )}
        </div>
      ))}

      <div className={`${styles.fieldGroup} ${styles.fullWidth}`}>
        <label className={styles.label}>Комментарий</label>
        <textarea
          className={styles.textarea}
          value={form.fields.comment}
          onChange={(e) => form.setField('comment', e.target.value)}
          placeholder="Заметки или ID3 комментарий..."
          rows={2}
        />
      </div>
    </div>
  </>
);
