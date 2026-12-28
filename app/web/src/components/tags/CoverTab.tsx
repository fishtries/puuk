import React from 'react';
import { Upload, Trash2, RotateCcw, Music2 } from 'lucide-react';
import { AuthorizedImage } from '../common/AuthorizedImage';
import type { TagEditorFormApi } from './useTagEditorForm';
import styles from './TagEditorModal.module.css';

function ChooseCover({ onChange }: { onChange: TagEditorFormApi['handleFileInputChange'] }) {
  const input = React.useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        id="track-editor-cover"
        ref={input}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        hidden
        onChange={onChange}
      />
      <button type="button" className={styles.coverBtn} onClick={() => input.current?.click()}>
        <Upload size={14} />
        <span>Выбрать файл</span>
      </button>
    </>
  );
}

export const CoverTab: React.FC<{ form: TagEditorFormApi }> = ({ form }) => (
  <div className={styles.coverTabContainer}>
    <div className={styles.coverPreviewCard}>
      <div className={styles.coverImageWrapper}>
        {form.coverAction === 'remove' ? (
          <div className={styles.coverRemovedBadge}>Будет удалена</div>
        ) : form.coverAction === 'replace' ? (
          <img src={form.coverPreviewUrl} alt="Предпросмотр обложки" className={styles.coverImagePreview} />
        ) : form.coverPreviewUrl ? (
          <AuthorizedImage src={form.coverPreviewUrl} alt="Предпросмотр обложки" className={styles.coverImagePreview} />
        ) : (
          <div className={styles.coverPlaceholder}>
            <Music2 size={40} />
            <span>Нет обложки</span>
          </div>
        )}
      </div>

      <div className={styles.coverStatusBadge}>
        {form.coverAction === 'remove'
          ? 'Удаление при сохранении'
          : form.coverAction === 'replace'
            ? 'Новая обложка выбрана'
            : 'Текущая обложка трека'}
      </div>
    </div>

    <div className={styles.coverActionCol}>
      <label
        htmlFor="track-editor-cover"
        className={`${styles.dropzone} ${form.isDraggingOver ? styles.dropzoneActive : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          form.setIsDraggingOver(true);
        }}
        onDragLeave={() => form.setIsDraggingOver(false)}
        onDrop={form.handleDrop}
      >
        <Upload size={28} color="var(--accent-color)" />
        <span className={styles.dropzoneTitle}>Перетащите обложку сюда или нажмите для выбора</span>
        <span className={styles.dropzoneHint}>Поддерживаются JPG, PNG, WebP (разрешение до 3000x3000px)</span>
      </label>

      <div className={styles.coverBtnsRow}>
        <ChooseCover onChange={form.handleFileInputChange} />

        {form.coverAction !== 'remove' && (
          <button
            type="button"
            className={`${styles.coverBtn} ${styles.coverBtnDanger}`}
            onClick={() => form.setCover({ action: 'remove' })}
          >
            <Trash2 size={14} />
            <span>Удалить обложку</span>
          </button>
        )}

        {form.coverAction !== 'keep' && (
          <button
            type="button"
            className={styles.coverBtn}
            onClick={() => form.setCover({ action: 'keep' })}
          >
            <RotateCcw size={14} />
            <span>Сбросить</span>
          </button>
        )}
      </div>
    </div>
  </div>
);
