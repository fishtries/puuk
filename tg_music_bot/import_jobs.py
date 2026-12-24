"""Persistent import snapshots and per-position state transitions."""
import json
import time

from download_queue import DownloadQueue


class ImportJobs(DownloadQueue):
    def __init__(self, path):
        super().__init__(path)
        with self.connect() as conn:
            conn.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS import_preferences (
                    user_id INTEGER PRIMARY KEY, mode TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS import_jobs (
                    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, owner_id INTEGER NOT NULL,
                    chat_id INTEGER NOT NULL, status_message INTEGER, request TEXT NOT NULL,
                    mode TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'new', kind TEXT,
                    title TEXT, error TEXT, result_id TEXT, playlist_id INTEGER
                );
                CREATE TABLE IF NOT EXISTS import_messages (
                    chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, job_id INTEGER NOT NULL,
                    PRIMARY KEY (chat_id, message_id)
                );
                CREATE TABLE IF NOT EXISTS import_positions (
                    job_id INTEGER NOT NULL, position INTEGER NOT NULL, source TEXT NOT NULL,
                    state TEXT NOT NULL DEFAULT 'pending', artifact TEXT, track_id TEXT,
                    error TEXT, retry_until REAL, run_after REAL NOT NULL DEFAULT 0,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (job_id, position)
                );
                CREATE TABLE IF NOT EXISTS import_repair_prompts (
                    chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL, job_id INTEGER NOT NULL,
                    position INTEGER NOT NULL, PRIMARY KEY(chat_id,message_id)
                );
                CREATE TABLE IF NOT EXISTS import_album_batches (
                    chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL, owner_id INTEGER NOT NULL,
                    files TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(chat_id,user_id,owner_id)
                );
                CREATE TABLE IF NOT EXISTS import_preview_messages (
                    chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
                    expires_at REAL NOT NULL, PRIMARY KEY(chat_id,user_id)
                );
                CREATE TABLE IF NOT EXISTS import_metadata_batches (
                    job_id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
                    created_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS import_metadata_entries (
                    job_id INTEGER NOT NULL, position INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
                    editions TEXT, PRIMARY KEY(job_id,position)
                );
                CREATE INDEX IF NOT EXISTS import_metadata_work ON import_metadata_entries(state,job_id,position);
                CREATE INDEX IF NOT EXISTS import_jobs_owner ON import_jobs(user_id, owner_id, state);
                CREATE INDEX IF NOT EXISTS import_positions_work ON import_positions(state, run_after);
            """)
            batch_columns = {column[1] for column in conn.execute('PRAGMA table_info(import_metadata_batches)')}
            if 'release_editions' not in batch_columns:
                conn.execute('ALTER TABLE import_metadata_batches ADD COLUMN release_editions TEXT')
            columns = {column[1] for column in conn.execute('PRAGMA table_info(import_jobs)')}
            if 'review' not in columns:
                conn.execute('ALTER TABLE import_jobs ADD COLUMN review TEXT')
            if 'initial_playlist' not in columns:
                conn.execute('ALTER TABLE import_jobs ADD COLUMN initial_playlist INTEGER NOT NULL DEFAULT 0')
            position_columns = {column[1] for column in conn.execute('PRAGMA table_info(import_positions)')}
            if 'sha256' not in position_columns:
                conn.execute('ALTER TABLE import_positions ADD COLUMN sha256 TEXT')
            if 'evidence' not in position_columns:
                conn.execute('ALTER TABLE import_positions ADD COLUMN evidence TEXT')
            if 'alternative' not in position_columns:
                conn.execute('ALTER TABLE import_positions ADD COLUMN alternative TEXT')

    def _recover_jobs(self):
        super()._recover_jobs()
        with self.connect() as conn:
            conn.execute("UPDATE import_jobs SET state='new' WHERE state='resolving'")
            conn.execute("UPDATE import_positions SET state='pending' WHERE state='downloading'")
            conn.execute('UPDATE import_preview_messages SET expires_at=0')
            conn.execute("""UPDATE import_positions SET state='skipped',run_after=0,
                error='Доставка не подтверждена. Проверьте чат перед повтором.'
                WHERE state='sending'""")

    def mode(self, owner_id, value=None):
        with self.connect() as conn:
            if value is not None:
                if value not in {'server', 'chat'}:
                    raise ValueError('Неизвестный режим')
                conn.execute("""INSERT INTO import_preferences VALUES (?,?)
                    ON CONFLICT(user_id) DO UPDATE SET mode=excluded.mode""", (owner_id, value))
            row = conn.execute('SELECT mode FROM import_preferences WHERE user_id=?', (owner_id,)).fetchone()
            return row[0] if row else 'server'

    def submit(self, telegram_id, owner_id, chat_id, message_id, request, mode):
        payload = json.dumps(request, sort_keys=True)
        with self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            duplicate = conn.execute('SELECT job_id FROM import_messages WHERE chat_id=? AND message_id=?',
                                     (chat_id, message_id)).fetchone()
            if duplicate:
                return duplicate[0], 'duplicate'
            active = conn.execute("""SELECT id, state FROM import_jobs
                WHERE user_id=? AND owner_id=? AND chat_id=? AND request=? AND mode=?
                AND state IN ('new','resolving','active','paused','review') ORDER BY id DESC LIMIT 1""",
                                  (telegram_id, owner_id, chat_id, payload, mode)).fetchone()
            if active:
                job_id = active['id']
                outcome = 'resumed' if active['state'] == 'paused' else 'duplicate'
                if outcome == 'resumed':
                    conn.execute("UPDATE import_jobs SET state='active' WHERE id=?", (job_id,))
            else:
                count = conn.execute("""SELECT COUNT(*) FROM import_jobs
                    WHERE state IN ('new','resolving','active','paused','review')""").fetchone()[0]
                if count >= 100:
                    raise ValueError('Очередь заполнена. Повторите позже.')
                job_id = conn.execute("""INSERT INTO import_jobs
                    (user_id,owner_id,chat_id,request,mode) VALUES (?,?,?,?,?)""",
                                      (telegram_id, owner_id, chat_id, payload, mode)).lastrowid
                outcome = 'created'
            conn.execute('INSERT INTO import_messages VALUES (?,?,?)', (chat_id, message_id, job_id))
            return job_id, outcome

    def job(self, job_id):
        with self.connect() as conn:
            return conn.execute('SELECT * FROM import_jobs WHERE id=?', (job_id,)).fetchone()

    def positions(self, job_id):
        with self.connect() as conn:
            return conn.execute('SELECT * FROM import_positions WHERE job_id=? ORDER BY position', (job_id,)).fetchall()

    def completed_vk_track(self, telegram_id, owner_id, chat_id, request):
        with self.connect() as conn:
            return conn.execute("""SELECT j.* FROM import_jobs j JOIN import_positions p ON p.job_id=j.id
                WHERE j.user_id=? AND j.owner_id=? AND j.chat_id=? AND j.request=?
                  AND j.mode='server' AND j.kind='track' AND j.state='finished' AND j.result_id=p.track_id
                  AND p.state='done' AND json_extract(p.source,'$.type')='vk'
                ORDER BY j.id DESC LIMIT 1""",
                (telegram_id, owner_id, chat_id, json.dumps(request, sort_keys=True))).fetchone()

    def completed_vk_collections(self, telegram_id, owner_id, offset, limit):
        with self.connect() as conn:
            return conn.execute("""SELECT j.* FROM import_jobs j
                WHERE j.user_id=? AND j.owner_id=? AND j.mode='server'
                  AND j.kind IN ('album','playlist') AND j.state='finished'
                  AND EXISTS(SELECT 1 FROM import_positions p WHERE p.job_id=j.id
                    AND p.state='done' AND p.track_id IS NOT NULL AND json_extract(p.source,'$.type')='vk')
                ORDER BY j.id DESC LIMIT ? OFFSET ?""", (telegram_id, owner_id, limit, offset)).fetchall()

    def start_metadata_batch(self, job_id, chat_id, message_id, positions, *, release_editions=None):
        with self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            if conn.execute("SELECT 1 FROM import_metadata_entries WHERE job_id=? AND state='pending'",
                            (job_id,)).fetchone():
                return False
            if conn.execute("SELECT COUNT(DISTINCT job_id) FROM import_metadata_entries WHERE state='pending'").fetchone()[0] >= 8:
                raise ValueError('Очередь обновления метаданных занята. Попробуйте позже.')
            conn.execute('''INSERT OR REPLACE INTO import_metadata_batches(
                             job_id,chat_id,message_id,created_at,release_editions) VALUES (?,?,?,?,?)''',
                         (job_id, chat_id, message_id, time.time(),
                          json.dumps(release_editions, ensure_ascii=False) if release_editions is not None else None))
            conn.execute('DELETE FROM import_metadata_entries WHERE job_id=?', (job_id,))
            conn.executemany('INSERT INTO import_metadata_entries(job_id,position) VALUES (?,?)',
                             ((job_id, position) for position in positions))
            return True

    def metadata_batch(self, job_id):
        with self.connect() as conn:
            return conn.execute('SELECT * FROM import_metadata_batches WHERE job_id=?', (job_id,)).fetchone()

    def save_metadata_release(self, job_id, editions):
        with self.connect() as conn:
            conn.execute('UPDATE import_metadata_batches SET release_editions=? WHERE job_id=?',
                         (json.dumps(editions, ensure_ascii=False), job_id))

    def metadata_entries(self, job_id):
        with self.connect() as conn:
            return conn.execute('SELECT * FROM import_metadata_entries WHERE job_id=? ORDER BY position',
                                (job_id,)).fetchall()

    def next_metadata_entry(self):
        with self.connect() as conn:
            return conn.execute("""SELECT e.* FROM import_metadata_entries e JOIN import_metadata_batches b USING(job_id)
                WHERE e.state='pending' ORDER BY b.created_at,e.position LIMIT 1""").fetchone()

    def finish_metadata_entry(self, job_id, position, state, editions=None):
        with self.connect() as conn:
            conn.execute('UPDATE import_metadata_entries SET state=?,editions=? WHERE job_id=? AND position=?',
                         (state, json.dumps(editions) if editions else None, job_id, position))

    def select_metadata_edition(self, job_id, token):
        with self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            rows = conn.execute("SELECT position,editions FROM import_metadata_entries WHERE job_id=? AND state='review'",
                                (job_id,)).fetchall()
            for row in rows:
                edition = next((item for item in json.loads(row['editions']) if item['token'] == token), None)
                if edition:
                    conn.execute("""UPDATE import_metadata_entries SET state='pending',editions=?
                        WHERE job_id=? AND position=?""", (json.dumps([edition]), job_id, row['position']))
                    return True
            return False

    def outstanding(self, telegram_id, owner_id):
        with self.connect() as conn:
            return conn.execute("""SELECT * FROM import_jobs j WHERE user_id=? AND owner_id=?
                AND (state IN ('new','resolving','active','paused','review') OR
                    (state='finished' AND EXISTS (SELECT 1 FROM import_positions p
                        WHERE p.job_id=j.id AND p.state!='done')))
                ORDER BY id DESC""", (telegram_id, owner_id)).fetchall()

    def set_message(self, job_id, message_id):
        with self.connect() as conn:
            conn.execute('UPDATE import_jobs SET status_message=? WHERE id=?', (message_id, job_id))

    def start_batch(self, chat_id, telegram_id, owner_id):
        with self.connect() as conn:
            conn.execute('INSERT OR IGNORE INTO import_album_batches(chat_id,user_id,owner_id) VALUES (?,?,?)',
                         (chat_id, telegram_id, owner_id))

    def batch_files(self, chat_id, telegram_id, owner_id):
        with self.connect() as conn:
            row = conn.execute('SELECT files FROM import_album_batches WHERE chat_id=? AND user_id=? AND owner_id=?',
                               (chat_id, telegram_id, owner_id)).fetchone()
            return json.loads(row['files']) if row else None

    def add_batch_file(self, chat_id, telegram_id, owner_id, message_id, file):
        with self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            row = conn.execute('SELECT files FROM import_album_batches WHERE chat_id=? AND user_id=? AND owner_id=?',
                               (chat_id, telegram_id, owner_id)).fetchone()
            if not row:
                return None
            files = json.loads(row['files'])
            if len(files) >= 1000 and str(message_id) not in files:
                raise ValueError('В одном альбоме можно собрать до 1000 файлов')
            files[str(message_id)] = file
            conn.execute('UPDATE import_album_batches SET files=? WHERE chat_id=? AND user_id=? AND owner_id=?',
                         (json.dumps(files), chat_id, telegram_id, owner_id))
            return len(files)

    def finish_batch(self, chat_id, telegram_id, owner_id):
        with self.connect() as conn:
            conn.execute('DELETE FROM import_album_batches WHERE chat_id=? AND user_id=? AND owner_id=?',
                         (chat_id, telegram_id, owner_id))

    def recoverable(self):
        with self.connect() as conn:
            return [row[0] for row in conn.execute("""SELECT id FROM import_jobs
                WHERE state='active' OR (state='finished' AND EXISTS (
                    SELECT 1 FROM import_positions p WHERE p.job_id=import_jobs.id AND p.state='ready'
                ))""")]

    def pending_cancellations(self):
        with self.connect() as conn:
            return conn.execute("""SELECT id,owner_id,playlist_id FROM import_jobs
                WHERE state='cancelled' AND initial_playlist=1 AND playlist_id IS NOT NULL""").fetchall()

    def cancellation_cleaned(self, job_id):
        with self.connect() as conn:
            conn.execute("UPDATE import_jobs SET initial_playlist=0 WHERE state='cancelled' AND id=?", (job_id,))

    def claim_snapshot(self):
        with self.connect() as conn:
            return conn.execute("""UPDATE import_jobs SET state='resolving' WHERE id=(
                SELECT id FROM import_jobs WHERE state='new' AND status_message IS NOT NULL
                ORDER BY id LIMIT 1) RETURNING *""").fetchone()

    def snapshot(self, job_id, title, kind, sources, playlist_id=None, *, initial=False, review=None,
                 retained=None):
        if not sources or len(sources) > 1000:
            raise ValueError('Недоступен полный список треков или превышен лимит в 1000 позиций')
        with self.connect() as conn:
            state = 'review' if review else 'active'
            changed = conn.execute("""UPDATE import_jobs SET title=?,kind=?,state=?,playlist_id=?,
                initial_playlist=?,review=? WHERE id=? AND state IN ('resolving','review')""",
                                   (title, kind, state, playlist_id, int(initial),
                                    json.dumps(review) if review else None, job_id)).rowcount
            if changed:
                conn.execute('DELETE FROM import_positions WHERE job_id=?', (job_id,))
                rows = []
                for index, source in enumerate(sources, 1):
                    track_id, removed = (retained or {}).get(source.get('slot'), (None, False))
                    rows.append((job_id, index, json.dumps(source),
                                 'done' if track_id or removed else 'pending', track_id))
                conn.executemany("""INSERT INTO import_positions(job_id,position,source,state,track_id)
                    VALUES (?,?,?,?,?)""", rows)
            return bool(changed)

    def claim_position(self):
        now = time.time()
        with self.connect() as conn:
            return conn.execute("""UPDATE import_positions SET state='downloading' WHERE (job_id,position)=(
                SELECT p.job_id,p.position FROM import_positions p JOIN import_jobs j ON j.id=p.job_id
                WHERE j.state IN ('active','finished') AND
                    (p.state='pending' OR (p.state='skipped' AND p.run_after>0 AND p.run_after<=?
                                          AND p.retry_until>?))
                    AND (j.mode='server' OR p.position<(
                        SELECT COALESCE(MIN(head.position),p.position)+12 FROM import_positions head
                        WHERE head.job_id=p.job_id AND head.state IN ('pending','downloading','ready')
                    ))
                ORDER BY (j.kind='track') DESC,p.job_id,p.position LIMIT 1) RETURNING *""", (now, now)).fetchone()

    def review_album(self, job_id, album):
        with self.connect() as conn:
            return bool(conn.execute("""UPDATE import_jobs SET state='review',review=? WHERE id=?
                AND kind='album' AND mode='server' AND state='active' AND result_id IS NULL""",
                                     (json.dumps({'album': album}), job_id)).rowcount)

    def choose_album_update(self, job_id, album, mode, existing):
        review = json.dumps({'album': album, 'album_update': mode})
        with self.connect() as conn:
            changed = conn.execute("""UPDATE import_jobs SET state='active',review=?,result_id=?
                WHERE id=? AND state='review' AND kind='album' AND mode='server'""",
                                   (review, str(album['id']), job_id)).rowcount
            if changed and existing:
                conn.executemany("""UPDATE import_positions SET state='done',track_id=?,artifact=NULL,
                    error=NULL,run_after=0 WHERE job_id=? AND position=? AND state IN ('pending','ready','skipped')""",
                                 [(track_id, job_id, position) for position, track_id in existing.items()])
            return bool(changed)

    def album_replaced(self, job_id, tracks):
        with self.connect() as conn:
            conn.executemany("""UPDATE import_positions SET state='done',artifact=NULL,track_id=?
                WHERE job_id=? AND position=? AND state='ready'""",
                             [(track_id, job_id, position) for position, track_id in tracks])
            conn.execute("UPDATE import_jobs SET state='finished' WHERE id=? AND state='active'", (job_id,))

    def expire_retries(self):
        with self.connect() as conn:
            return {row[0] for row in conn.execute("""UPDATE import_positions SET run_after=0
                WHERE state='skipped' AND run_after>0 AND retry_until<=? RETURNING job_id""",
                                                  (time.time(),))}

    def mark_wrong_version(self, track_id):
        with self.connect() as conn:
            rows = conn.execute("""UPDATE import_positions SET state='skipped',run_after=0,
                error='Подтвердилась другая версия. Повторите поиск оригинала.'
                WHERE track_id=? AND state='done' AND job_id IN (
                    SELECT id FROM import_jobs WHERE mode='server' AND state IN ('active','finished')
                ) RETURNING job_id""", (track_id,))
            return {row[0] for row in rows}

    def remember_repair(self, chat_id, message_id, job_id, position):
        with self.connect() as conn:
            conn.execute('INSERT INTO import_repair_prompts VALUES (?,?,?,?)',
                         (chat_id, message_id, job_id, position))

    def repair(self, chat_id, reply_id, message_id, telegram_id, owner_id, replacement):
        with self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            prompt = conn.execute("""SELECT r.job_id,r.position,p.source,p.state,j.state AS job_state
                FROM import_repair_prompts r JOIN import_positions p
                  ON p.job_id=r.job_id AND p.position=r.position JOIN import_jobs j ON j.id=r.job_id
                WHERE r.chat_id=? AND r.message_id=? AND j.user_id=? AND j.owner_id=?""",
                                  (chat_id, reply_id, telegram_id, owner_id)).fetchone()
            if not prompt:
                return None
            job_id = prompt['job_id']
            duplicate = conn.execute('SELECT job_id FROM import_messages WHERE chat_id=? AND message_id=?',
                                     (chat_id, message_id)).fetchone()
            if duplicate:
                return job_id
            if prompt['state'] != 'skipped' or prompt['job_state'] not in {'active', 'finished'}:
                raise ValueError('Эта позиция уже обрабатывается или импорт закрыт')
            self._replace_skipped(conn, job_id, prompt['position'], prompt['source'], replacement)
            conn.execute('INSERT INTO import_messages VALUES (?,?,?)', (chat_id, message_id, job_id))
            return job_id

    @staticmethod
    def _replace_skipped(conn, job_id, position, original, replacement):
        source = json.loads(original)
        source['replacement'] = replacement
        conn.execute("""UPDATE import_positions SET state='pending',source=?,retry_until=0,run_after=0
            WHERE job_id=? AND position=?""", (json.dumps(source), job_id, position))

    def choose_recovery_candidate(self, job_id, position, telegram_id, owner_id, candidate):
        with self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            row = conn.execute("""SELECT p.source FROM import_positions p JOIN import_jobs j ON p.job_id=j.id
                WHERE j.id=? AND p.position=? AND j.user_id=? AND j.owner_id=?
                  AND p.state='skipped' AND j.state IN ('active','finished')""",
                               (job_id, position, telegram_id, owner_id)).fetchone()
            if not row:
                return False
            self._replace_skipped(conn, job_id, position, row['source'], {'candidate': candidate})
            return True

    def remember_preview_message(self, chat_id, telegram_id, message_id, expires_at):
        with self.connect() as conn:
            conn.execute("""INSERT INTO import_preview_messages VALUES (?,?,?,?)
                ON CONFLICT(chat_id,user_id) DO UPDATE SET message_id=excluded.message_id,expires_at=excluded.expires_at""",
                         (chat_id, telegram_id, message_id, expires_at))

    def preview_message(self, chat_id, telegram_id):
        with self.connect() as conn:
            return conn.execute('SELECT * FROM import_preview_messages WHERE chat_id=? AND user_id=?',
                                (chat_id, telegram_id)).fetchone()

    def expired_preview_messages(self, now):
        with self.connect() as conn:
            return conn.execute('SELECT * FROM import_preview_messages WHERE expires_at<=? LIMIT 64',
                                (now,)).fetchall()

    def forget_preview_message(self, chat_id, telegram_id, message_id):
        with self.connect() as conn:
            conn.execute('DELETE FROM import_preview_messages WHERE chat_id=? AND user_id=? AND message_id=?',
                         (chat_id, telegram_id, message_id))

    def interrupt(self, job_id, position):
        with self.connect() as conn:
            conn.execute("""UPDATE import_positions SET state='pending' WHERE job_id=?
                AND position=? AND state='downloading'""", (job_id, position))

    def downloaded(self, job_id, position, artifact):
        with self.connect() as conn:
            return bool(conn.execute("""UPDATE import_positions SET state='ready',artifact=?,error=NULL,
                sha256=?,evidence=?
                WHERE job_id=? AND position=? AND state='downloading'
                AND EXISTS (SELECT 1 FROM import_jobs WHERE id=? AND (state IN ('active','finished')
                    OR (state='review' AND json_extract(review, '$.album.id') IS NOT NULL)))""",
                                     (json.dumps(artifact), artifact['sha256'],
                                      json.dumps(artifact.get('evidence') or {}), job_id, position, job_id)).rowcount)

    def skip(self, job_id, position, reason, *, temporary=False, alternative=None):
        now = time.time()
        with self.connect() as conn:
            row = conn.execute("""SELECT retry_until, attempts FROM import_positions p
                JOIN import_jobs j ON p.job_id=j.id WHERE j.id=? AND p.position=?
                AND (j.state IN ('active','finished')
                    OR (j.state='review' AND json_extract(j.review, '$.album.id') IS NOT NULL))
                AND p.state IN ('ready','downloading','sending')""",
                               (job_id, position)).fetchone()
            if row is None:
                return
            deadline = row['retry_until']
            if temporary and deadline is None:
                deadline = now + 86400
            attempts = row['attempts'] + 1
            next_try = now + min(3600, 30 * 2 ** min(attempts, 7))
            conn.execute("""UPDATE import_positions SET state='skipped',error=?,artifact=NULL,
                attempts=?,retry_until=?,run_after=?,alternative=? WHERE job_id=? AND position=?""",
                         (reason, attempts, deadline, next_try if temporary and next_try < deadline else 0,
                          json.dumps(alternative) if alternative else None, job_id, position))

    def deliverable(self, job_id, mode):
        with self.connect() as conn:
            return conn.execute("""SELECT p.* FROM import_positions p
                WHERE p.job_id=? AND p.state='ready' AND (?='server' OR NOT EXISTS (
                    SELECT 1 FROM import_positions earlier WHERE earlier.job_id=p.job_id
                    AND earlier.position<p.position AND earlier.state IN ('pending','downloading','ready','sending')
                )) ORDER BY p.position LIMIT 1""", (job_id, mode)).fetchone()

    def chat_sending(self, job_id, position, *, delayed=False):
        old, new = ('sending', 'ready') if delayed else ('ready', 'sending')
        with self.connect() as conn:
            return bool(conn.execute("""UPDATE import_positions SET state=? WHERE job_id=?
                AND position=? AND state=?""", (new, job_id, position, old)).rowcount)

    def delivered(self, job_id, position, track_id=None, result_id=None):
        with self.connect() as conn:
            conn.execute("""UPDATE import_positions SET state='done',artifact=NULL,track_id=?
                WHERE job_id=? AND position=? AND state IN ('ready','sending')""", (track_id, job_id, position))
            if result_id is not None:
                conn.execute('UPDATE import_jobs SET result_id=? WHERE id=?', (str(result_id), job_id))

    def settle(self, job_id):
        with self.connect() as conn:
            conn.execute("""UPDATE import_jobs SET state='finished' WHERE id=? AND state='active'
                AND NOT EXISTS (SELECT 1 FROM import_positions WHERE job_id=?
                    AND state IN ('pending','downloading','ready','sending'))""", (job_id, job_id))

    def fail(self, job_id, reason):
        with self.connect() as conn:
            conn.execute("""UPDATE import_jobs SET state='failed',error=?
                WHERE id=? AND state IN ('resolving','active','finished','review')""", (reason, job_id))

    def control(self, job_id, telegram_id, owner_id, action, position=0):
        with self.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            job = conn.execute('SELECT * FROM import_jobs WHERE id=? AND user_id=? AND owner_id=?',
                               (job_id, telegram_id, owner_id)).fetchone()
            if not job:
                return False
            if action == 'retry' and job['state'] in {'active', 'finished'}:
                return bool(conn.execute("""UPDATE import_positions SET state='pending',run_after=0,
                    retry_until=0 WHERE job_id=? AND state='skipped' AND run_after=0
                    AND (?=0 OR position=?)""", (job_id, position, position)).rowcount)
            transitions = {'pause': ('active', 'paused'), 'resume': ('paused', 'active')}
            if action in transitions and job['kind'] == 'playlist':
                previous, target = transitions[action]
                return bool(conn.execute('UPDATE import_jobs SET state=? WHERE id=? AND state=?',
                                         (target, job_id, previous)).rowcount)
            replace_album = job['kind'] == 'album' and json.loads(job['review'] or '{}').get('album_update') == 'replace'
            if action == 'cancel' and (job['kind'] == 'playlist' or job['state'] == 'review' or replace_album):
                return bool(conn.execute("""UPDATE import_jobs SET state='cancelled' WHERE id=?
                    AND state IN ('active','paused','review')""", (job_id,)).rowcount)
            return False
