import React from 'react';
import { FileAudio, Link2, Loader2, Upload, X } from 'lucide-react';
import { formatFileSize } from './tagFormatters';
import type { TagEditorFormApi } from './useTagEditorForm';
import styles from './TagEditorModal.module.css';

export const ReplaceTab: React.FC<{ form: TagEditorFormApi }> = ({ form }) => {
  const audioInputRef = React.useRef<HTMLInputElement | null>(null);
  const canSubmit =
    !form.isReplacing &&
    (form.replaceSourceMode === 'file' ? Boolean(form.replaceFile) : Boolean(form.replaceUrl.trim()));

  return (
    <div className={styles.replaceContainer}>
      <div className={styles.replaceModeSwitch} role="tablist" aria-label="Способ замены трека">
        <button
          type="button"
          role="tab"
          aria-selected={form.replaceSourceMode === 'file'}
          className={`${styles.replaceModeBtn} ${form.replaceSourceMode === 'file' ? styles.replaceModeBtnActive : ''}`}
          onClick={() => form.setReplaceSourceMode('file')}
          disabled={form.isReplacing}
        >
          <Upload size={15} />
          <span>Файлом</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={form.replaceSourceMode === 'link'}
          className={`${styles.replaceModeBtn} ${form.replaceSourceMode === 'link' ? styles.replaceModeBtnActive : ''}`}
          onClick={() => form.setReplaceSourceMode('link')}
          disabled={form.isReplacing}
        >
          <Link2 size={15} />
          <span>Ссылкой</span>
        </button>
      </div>

      {form.replaceSourceMode === 'file' ? (
        <div
          className={`${styles.dropzone} ${form.isDraggingAudio ? styles.dropzoneActive : ''}`}
          onClick={() => !form.isReplacing && audioInputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            if (!form.isReplacing) form.setIsDraggingAudio(true);
          }}
          onDragLeave={() => form.setIsDraggingAudio(false)}
          onDrop={(e) => {
            if (!form.isReplacing) form.handleAudioDrop(e);
            else e.preventDefault();
          }}
        >
          <FileAudio size={28} color="var(--accent-color)" />
          {form.replaceFile ? (
            <div className={styles.replaceSelectedFile}>
              <span className={styles.dropzoneTitle}>{form.replaceFile.name}</span>
              <span className={styles.dropzoneHint}>
                {formatFileSize(form.replaceFile.size)} — готов к замене
              </span>
              <button
                type="button"
                className={styles.replaceClearBtn}
                onClick={(e) => {
                  e.stopPropagation();
                  form.setReplaceFile(null);
                }}
                disabled={form.isReplacing}
              >
                <X size={13} />
                <span>Убрать файл</span>
              </button>
            </div>
          ) : (
            <>
              <span className={styles.dropzoneTitle}>Перетащите аудиофайл сюда или нажмите для выбора</span>
              <span className={styles.dropzoneHint}>Поддерживаются MP3, FLAC, M4A, OGG, Opus, WAV, AAC (до 500 МБ)</span>
            </>
          )}
          <input
            ref={audioInputRef}
            type="file"
            accept=".mp3,.flac,.m4a,.mp4,.ogg,.opus,.wav,.aac,audio/*"
            style={{ display: 'none' }}
            onChange={form.handleAudioFileInputChange}
            disabled={form.isReplacing}
          />
        </div>
      ) : (
        <div className={styles.replaceLinkCard}>
          <label className={styles.label} htmlFor="puuk-replace-url-input">
            Ссылка на трек или аудиофайл
          </label>
          <div className={styles.replaceLinkInputRow}>
            <input
              id="puuk-replace-url-input"
              type="url"
              className={styles.input}
              value={form.replaceUrl}
              onChange={(e) => form.setReplaceUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canSubmit) {
                  e.preventDefault();
                  void form.handleReplaceAudio();
                }
              }}
              placeholder="https://open.spotify.com/track/... или YouTube / SoundCloud / VK / .mp3"
              disabled={form.isReplacing}
            />
            {form.replaceUrl && (
              <button
                type="button"
                className={styles.replaceInputClearBtn}
                onClick={() => form.setReplaceUrl('')}
                disabled={form.isReplacing}
                aria-label="Очистить ссылку"
              >
                <X size={15} />
              </button>
            )}
          </div>
          <span className={styles.replaceLinkHint}>
            Поддерживаются одиночные треки YouTube, YouTube Music, Spotify, SoundCloud, VK Музыки и прямые ссылки на аудиофайлы.
          </span>
        </div>
      )}

      <label className={styles.replaceOptionRow}>
        <input
          type="checkbox"
          checked={form.replaceKeepMetadata}
          onChange={(e) => form.setReplaceKeepMetadata(e.target.checked)}
          disabled={form.isReplacing}
        />
        <div className={styles.replaceOptionTexts}>
          <span className={styles.resyncTitle}>Сохранить текущие теги и обложку Puuk</span>
          <span className={styles.resyncDesc}>
            Если выключить, название, исполнитель, альбом, текст и обложка будут взяты из нового аудиофайла.
          </span>
        </div>
      </label>

      <div className={styles.replaceActionBar}>
        <span className={styles.replaceActionHint}>
          Плейлисты, избранное, история прослушиваний и ссылка на трек сохранятся.
        </span>
        <button
          type="button"
          className={styles.saveBtn}
          onClick={() => void form.handleReplaceAudio()}
          disabled={!canSubmit}
        >
          {form.isReplacing ? (
            <>
              <Loader2 size={15} className={styles.spinner} />
              <span>{form.replaceSourceMode === 'link' ? 'Загрузка по ссылке...' : 'Замена аудио...'}</span>
            </>
          ) : (
            <>
              <FileAudio size={15} />
              <span>Заменить трек</span>
            </>
          )}
        </button>
      </div>
    </div>
  );
};
