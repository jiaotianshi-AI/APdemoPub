'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

// 测试记录表的定义（迁移时也用它建临时表，保证两处一致）
// 状态：scheduled 待测试 / in_progress 测试中 / submitted 已提交待评分 / graded 已评分
function assessmentsDdl(name) {
  return `CREATE TABLE IF NOT EXISTS ${name} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_by INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  subject TEXT NOT NULL,
  unit TEXT NOT NULL,
  unit_start_date TEXT NOT NULL,
  unit_start_at TEXT NOT NULL,
  scheduled_wall TEXT NOT NULL,
  scheduled_at TEXT NOT NULL,
  timezone TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 60,
  status TEXT NOT NULL CHECK (status IN ('scheduled','in_progress','submitted','graded')),
  score INTEGER CHECK (score BETWEEN 1 AND 5),
  graded_at TEXT,
  graded_by TEXT,
  attempt_no INTEGER NOT NULL DEFAULT 1,
  retake_of INTEGER REFERENCES assessments(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;
}

// 数据库版本迁移。user_version：0 = 最初版本（status 只有 scheduled/graded，没有 duration_minutes）；1 = 加入测试流程；2 = 加入每题回答与评分
function migrate() {
  const hasAssessments = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'assessments'").get();
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (hasAssessments && version < 1) {
    // 重建 assessments（SQLite 不能直接修改 CHECK 约束）。按官方推荐的步骤：先关外键，在事务里重建，再开外键
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec(assessmentsDdl('assessments_new'));
      db.exec(`INSERT INTO assessments_new (id, student_id, created_by, subject, unit, unit_start_date, unit_start_at, scheduled_wall, scheduled_at, timezone, duration_minutes, status, score, graded_at, graded_by, attempt_no, retake_of, created_at, updated_at)
        SELECT id, student_id, created_by, subject, unit, unit_start_date, unit_start_at, scheduled_wall, scheduled_at, timezone, 60, status, score, graded_at, graded_by, attempt_no, retake_of, created_at, updated_at FROM assessments`);
      db.exec('DROP TABLE assessments');
      db.exec('ALTER TABLE assessments_new RENAME TO assessments');
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (e) { /* ignore */ }
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
  return version;
}
const startVersion = migrate();

db.exec(`
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  username_key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('student','supervisor','support','admin')),
  password_hash TEXT NOT NULL,
  must_change_password INTEGER NOT NULL DEFAULT 1,
  disabled INTEGER NOT NULL DEFAULT 0,
  subject TEXT,
  timezone TEXT NOT NULL DEFAULT 'America/Vancouver',
  created_at TEXT NOT NULL,
  last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS supervisor_students (
  supervisor_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (supervisor_id, student_id)
);
CREATE TABLE IF NOT EXISTS support_supervisors (
  support_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  supervisor_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (support_id, supervisor_id)
);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stored_name TEXT NOT NULL UNIQUE,
  original_name TEXT NOT NULL,
  size INTEGER NOT NULL,
  uploaded_by INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);
${assessmentsDdl("assessments")}
CREATE INDEX IF NOT EXISTS idx_assessments_student ON assessments (student_id, scheduled_at);
CREATE TABLE IF NOT EXISTS assessment_files (
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('question','answer')),
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (assessment_id, file_id, role)
);
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assessment_id INTEGER NOT NULL UNIQUE REFERENCES assessments(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  submitted_at TEXT,
  auto_submitted INTEGER NOT NULL DEFAULT 0,
  method TEXT NOT NULL CHECK (method IN ('typed','paper')),
  early INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS answers (
  attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (attempt_id, file_id)
);
CREATE TABLE IF NOT EXISTS attempt_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  ts TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('leave','return')),
  reason TEXT
);
-- 每道题的回答 PDF（扫描件）和评分。question_file_id 是该测试里那道题的 PDF（assessment_files 里 role = 'question' 的文件）
CREATE TABLE IF NOT EXISTS question_answers (
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  question_file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  PRIMARY KEY (assessment_id, question_file_id)
);
CREATE TABLE IF NOT EXISTS question_scores (
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  question_file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  score INTEGER NOT NULL CHECK (score BETWEEN 1 AND 5),
  PRIMARY KEY (assessment_id, question_file_id)
);
-- 每道题的权重（没有记录就是默认的 1）
CREATE TABLE IF NOT EXISTS question_weights (
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  question_file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  weight INTEGER NOT NULL CHECK (weight BETWEEN 1 AND 100),
  PRIMARY KEY (assessment_id, question_file_id)
);
-- 设置（键值）：AI 模型、加密后的 API 密钥、判分系统提示语等
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
-- 每道题的判分标准 PDF（只有督导者和 AI 判分能用，学生看不到）
CREATE TABLE IF NOT EXISTS question_rubrics (
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  question_file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  PRIMARY KEY (assessment_id, question_file_id)
);
-- AI 判分记录（成功和失败都记录；不含学生姓名等身份信息）
CREATE TABLE IF NOT EXISTS ai_grades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  question_file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  requested_by INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('text','pdf')),
  status TEXT NOT NULL CHECK (status IN ('ok','error')),
  score INTEGER CHECK (score BETWEEN 1 AND 5),
  feedback TEXT,
  model TEXT,
  error_code TEXT,
  error_message TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_grades_q ON ai_grades (assessment_id, question_file_id, id);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor_name TEXT,
  action TEXT NOT NULL,
  target_name TEXT,
  detail TEXT
);
`);

// 4 = 账号增加时区字段（旧账号默认温哥华）
if (!db.prepare('PRAGMA table_info(accounts)').all().some((c) => c.name === 'timezone')) {
  db.exec("ALTER TABLE accounts ADD COLUMN timezone TEXT NOT NULL DEFAULT 'America/Vancouver'");
}
if (!db.prepare('PRAGMA table_info(ai_grades)').all().some((c) => c.name === 'provider')) {
  db.exec('ALTER TABLE ai_grades ADD COLUMN provider TEXT'); // 6 = AI 服务商（Anthropic / OpenAI / DeepSeek / 自定义）
}
if (startVersion < 6) db.exec('PRAGMA user_version = 6'); // 4 = 账号时区；5 = AI 判分（设置、判分标准、判分记录）；6 = AI 服务商

// 7 = 学习科目固定列表（每个科目对应一个学习板块：apdemo 或 writing）。旧账号里已有的科目全部登记为 apdemo 板块
db.exec(`CREATE TABLE IF NOT EXISTS subjects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  direction TEXT NOT NULL CHECK (direction IN ('apdemo', 'writing')),
  disabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
)`);
if (startVersion < 7) {
  const now = new Date().toISOString();
  const ins = db.prepare("INSERT OR IGNORE INTO subjects (name, direction, created_at) VALUES (?, ?, ?)");
  ins.run('AP Biology', 'apdemo', now);
  ins.run('Writing', 'writing', now);
  for (const r of db.prepare("SELECT DISTINCT subject FROM accounts WHERE type = 'student' AND subject IS NOT NULL AND subject != ''").all()) ins.run(r.subject, 'apdemo', now);
  db.exec('PRAGMA user_version = 7');
}

// 8 = 写作板块：学生的年级、监护人同意记录，以及写作日程、题目库、每天一篇的作文、每一轮建议、最终评分、安全标记
for (const [col, ddl] of [['grade', 'TEXT'], ['consent_at', 'TEXT'], ['consent_by', 'TEXT']]) {
  if (!db.prepare('PRAGMA table_info(accounts)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE accounts ADD COLUMN ${col} ${ddl}`);
}
db.exec(`
CREATE TABLE IF NOT EXISTS writing_schedules (
  student_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  time_of_day TEXT NOT NULL,              -- 'HH:MM'，学生所在时区的当地时间
  days INTEGER NOT NULL DEFAULT 127,      -- 星期位图：bit0=周一 … bit6=周日
  paused INTEGER NOT NULL DEFAULT 0,
  start_date TEXT NOT NULL,               -- 生效起始日（学生当地日期）
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS writing_prompts (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  hint TEXT,
  used_at TEXT,                           -- 孩子选写这个题目的时间；已用的题目不能再修改或删除
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_writing_prompts_student ON writing_prompts(student_id);
CREATE TABLE IF NOT EXISTS writing_sessions (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  day TEXT NOT NULL,                      -- 学生当地日期，每天一篇
  prompt_id INTEGER REFERENCES writing_prompts(id) ON DELETE SET NULL,
  prompt_title TEXT NOT NULL,
  grade TEXT,                             -- 当天的年级快照
  status TEXT NOT NULL DEFAULT 'writing' CHECK (status IN ('writing', 'done')),
  draft TEXT NOT NULL DEFAULT '',
  final_text TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (student_id, day)
);
CREATE TABLE IF NOT EXISTS writing_turns (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES writing_sessions(id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  essay TEXT NOT NULL,                    -- 这一轮开始时的作文快照
  score INTEGER CHECK (score BETWEEN 1 AND 5),
  feedback TEXT,
  questions TEXT,                         -- JSON：[{type, text, quote}]
  answers TEXT,                           -- JSON：孩子的回答
  done INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE (session_id, round)
);
CREATE TABLE IF NOT EXISTS writing_grades (
  session_id INTEGER PRIMARY KEY REFERENCES writing_sessions(id) ON DELETE CASCADE,
  ai_score INTEGER CHECK (ai_score BETWEEN 1 AND 5),
  supervisor_score INTEGER CHECK (supervisor_score BETWEEN 1 AND 5),
  supervisor_comment TEXT,
  model TEXT,
  provider TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS writing_flags (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES writing_sessions(id) ON DELETE CASCADE,
  reason TEXT,
  reviewed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
`);
if (startVersion < 8) db.exec('PRAGMA user_version = 8');
// 9 = 每一轮记录 AI 用量（模型、服务商、token）和安全标记，供管理员查看用量
for (const [col, ddl] of [['input_tokens', 'INTEGER'], ['output_tokens', 'INTEGER'], ['model', 'TEXT'], ['provider', 'TEXT'], ['flag', 'INTEGER NOT NULL DEFAULT 0']]) {
  if (!db.prepare('PRAGMA table_info(writing_turns)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE writing_turns ADD COLUMN ${col} ${ddl}`);
}
if (startVersion < 9) db.exec('PRAGMA user_version = 9');
// 10 = 意见与计划（Note 页面）：每条记录提交者账号名（快照）、角色、提交时间、提交时所在页面；管理员可改状态和备注
db.exec(`
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,  -- 编号永不重复使用：审计日志和导出的“编号”都靠它指向同一条意见（删除后新意见也不会拿到旧编号）
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,   -- 账号被删除后，记录保留（用 username 快照显示）
  username TEXT NOT NULL,
  role TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT '',     -- 学生所属板块：apdemo / writing；其他角色为空
  body TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',        -- 提交时所在页面，例如 /writing
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'planned', 'doing', 'done', 'wontdo')),
  admin_reply TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_created ON notes (created_at);
CREATE INDEX IF NOT EXISTS idx_notes_account ON notes (account_id);
CREATE INDEX IF NOT EXISTS idx_notes_status ON notes (status);
`);
if (startVersion < 10) db.exec('PRAGMA user_version = 10');
// 11 = 每日一题（AP 板块）：每个学生一份题库（题目 PDF + 判分标准 PDF + Unit/知识点标签）、出题日程、每天推给学生的题和作答、评分
db.exec(`
CREATE TABLE IF NOT EXISTS dq_settings (
  student_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  time_of_day TEXT NOT NULL,              -- 'HH:MM'，学生所在时区的当地时间；到点之后才推当天的题
  days INTEGER NOT NULL DEFAULT 127,      -- 星期位图：bit0=周一 … bit6=周日
  paused INTEGER NOT NULL DEFAULT 0,
  units TEXT NOT NULL DEFAULT '',         -- 出题范围：逗号分隔的 Unit 号（如 '1,2'）；空 = 全部
  start_date TEXT NOT NULL,               -- 生效起始日（学生当地日期）
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dq_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  unit INTEGER CHECK (unit IS NULL OR unit BETWEEN 1 AND 8),
  tags TEXT NOT NULL DEFAULT '[]',        -- 知识点标签（JSON 数组）
  difficulty INTEGER NOT NULL DEFAULT 2 CHECK (difficulty BETWEEN 1 AND 3),
  question_file_id INTEGER NOT NULL REFERENCES files(id),
  rubric_file_id INTEGER NOT NULL REFERENCES files(id),
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dq_questions_student ON dq_questions (student_id);
CREATE TABLE IF NOT EXISTS dq_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES dq_questions(id) ON DELETE CASCADE,
  assigned_day TEXT NOT NULL,             -- 推出这道题的那天（学生当地日期）；每天最多推一道
  assigned_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'submitted', 'graded')),
  answer_text TEXT NOT NULL DEFAULT '',
  answer_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  submitted_at TEXT,
  ai_score INTEGER CHECK (ai_score IS NULL OR ai_score BETWEEN 1 AND 5),
  ai_feedback TEXT NOT NULL DEFAULT '',
  ai_model TEXT,
  ai_error TEXT NOT NULL DEFAULT '',
  ai_tries INTEGER NOT NULL DEFAULT 0,
  score INTEGER CHECK (score IS NULL OR score BETWEEN 1 AND 5),   -- 最终评分：督导者改过就以督导者的为准，否则用 AI 的
  score_by TEXT NOT NULL DEFAULT '',      -- 'ai' | 'supervisor'
  comment TEXT NOT NULL DEFAULT '',
  rubric_released INTEGER NOT NULL DEFAULT 0,  -- 督导者放开后，学生才能看判分标准（参考答案）
  graded_at TEXT,
  UNIQUE (student_id, question_id),
  UNIQUE (student_id, assigned_day)
);
CREATE INDEX IF NOT EXISTS idx_dq_assign_student ON dq_assignments (student_id, assigned_day);
`);
if (startVersion < 11) db.exec('PRAGMA user_version = 11');

// 每日一题·第二步（分析）：家长选定的重点知识点，和 AI 分析报告（保留历史，页面显示最新一份）
db.exec(`
CREATE TABLE IF NOT EXISTS dq_focus (
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  tag_key TEXT NOT NULL,                -- 小写、去掉首尾空格后的知识点
  tag TEXT NOT NULL,                    -- 显示用的写法
  created_at TEXT NOT NULL,
  PRIMARY KEY (student_id, tag_key)
);
CREATE TABLE IF NOT EXISTS dq_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  graded_count INTEGER NOT NULL,        -- 生成时已评分的题数（用来判断报告是否过期）
  model TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL                 -- JSON：summary / strengths / weaknesses / nextSteps
);
CREATE INDEX IF NOT EXISTS idx_dq_reports_student ON dq_reports (student_id, id);
`);
if (startVersion < 12) db.exec('PRAGMA user_version = 12');
// 13 = 题库（阶段 1）：题库、题目、导入任务、作答记录（使用日志；阶段 2 的测试和每日练习都往里写）
db.exec(`
CREATE TABLE IF NOT EXISTS bq_banks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',          -- JSON：这个题库的知识点词表；AI 和管理员只能从里面选
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bq_banks_name ON bq_banks (name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS bq_jobs (       -- 一次 zip 导入
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_id INTEGER NOT NULL REFERENCES bq_banks(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL DEFAULT '',
  source_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','extracting','organizing','analyzing','done','error')),
  total_files INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS bq_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_id INTEGER NOT NULL REFERENCES bq_banks(id) ON DELETE CASCADE,
  job_id INTEGER REFERENCES bq_jobs(id) ON DELETE SET NULL,
  year INTEGER,
  number TEXT NOT NULL DEFAULT '',
  qtype TEXT NOT NULL DEFAULT 'frq' CHECK (qtype IN ('mcq','frq')),
  question_file_id INTEGER NOT NULL REFERENCES files(id),
  rubric_file_id INTEGER REFERENCES files(id),   -- 评分标准；选择题也可能是“同年的答案表”（多道题共用一个文件）
  tags TEXT NOT NULL DEFAULT '[]',
  answer_key TEXT NOT NULL DEFAULT '',            -- 选择题正确选项 A–E
  answer_source TEXT NOT NULL DEFAULT '' CHECK (answer_source IN ('', 'pdf', 'ai', 'admin')),
  max_score INTEGER,                              -- FRQ 满分（原始分），阶段 2 用
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','analyzing','done','error')),
  flags TEXT NOT NULL DEFAULT '[]',               -- JSON：需要检查的地方，如 answer_by_ai / no_answer / no_tags / no_year
  ai_error TEXT NOT NULL DEFAULT '',
  source_name TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bq_q_bank ON bq_questions (bank_id, year, number);
CREATE INDEX IF NOT EXISTS idx_bq_q_status ON bq_questions (status);

CREATE TABLE IF NOT EXISTS bq_job_files (   -- 导入时从 zip 里取出的每个 PDF，及 AI 整理后的角色
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES bq_jobs(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  file_id INTEGER NOT NULL REFERENCES files(id),
  year INTEGER,                                   -- 答案表适用的年份（0/空 = 不确定）
  role TEXT NOT NULL DEFAULT '' CHECK (role IN ('', 'question', 'rubric', 'key', 'unmatched'))
);
CREATE INDEX IF NOT EXISTS idx_bq_jf_job ON bq_job_files (job_id);

CREATE TABLE IF NOT EXISTS bq_attempts (    -- 作答记录 = 使用日志
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id INTEGER REFERENCES bq_questions(id) ON DELETE SET NULL,
  bank_id INTEGER REFERENCES bq_banks(id) ON DELETE SET NULL,
  student_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  student_name TEXT NOT NULL,                   -- 账号名快照：账号删除后记录仍保留
  source TEXT NOT NULL DEFAULT 'test' CHECK (source IN ('test', 'practice')),
  source_id INTEGER,
  answer_text TEXT NOT NULL DEFAULT '',
  answer_option TEXT NOT NULL DEFAULT '',
  score REAL,
  max_score REAL,
  ai_feedback TEXT NOT NULL DEFAULT '',
  seconds INTEGER NOT NULL DEFAULT 0,
  answered_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bq_att_q ON bq_attempts (question_id);
CREATE INDEX IF NOT EXISTS idx_bq_att_student ON bq_attempts (student_id, answered_at);
CREATE INDEX IF NOT EXISTS idx_bq_att_time ON bq_attempts (answered_at);
`);
if (startVersion < 13) db.exec('PRAGMA user_version = 13');
// 14 = 题组：一道题可以有多个小问（共用题干）、多个 PDF（合并为一题）
for (const [col, ddl] of [['part_count', 'INTEGER NOT NULL DEFAULT 1'], ['parts_checked', 'INTEGER NOT NULL DEFAULT 0']]) {
  if (!db.prepare('PRAGMA table_info(bq_questions)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE bq_questions ADD COLUMN ${col} ${ddl}`);
}
db.exec(`
CREATE TABLE IF NOT EXISTS bq_question_files (   -- 合并后的题目：除主 PDF 以外的题目 PDF / 评分标准 PDF（按 pos 排序）
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question_id INTEGER NOT NULL REFERENCES bq_questions(id) ON DELETE CASCADE,
  file_id INTEGER NOT NULL REFERENCES files(id),
  kind TEXT NOT NULL CHECK (kind IN ('question', 'rubric')),
  pos INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bq_qf_q ON bq_question_files (question_id);
CREATE INDEX IF NOT EXISTS idx_bq_qf_f ON bq_question_files (file_id);
`);
if (startVersion < 14) db.exec('PRAGMA user_version = 14');
// 15 = 诊断信息：每次导入和每道题 AI 分析的过程记录（供管理员下载诊断报告）
for (const [tbl, col] of [['bq_jobs', 'diag'], ['bq_questions', 'ai_diag']]) {
  if (!db.prepare(`PRAGMA table_info(${tbl})`).all().some((c) => c.name === col)) db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
}
if (startVersion < 15) db.exec('PRAGMA user_version = 15');
// 16 = 年度答案文件适用的题型（选择题答案表 / FRQ 评分标准或答案 / 都适用）
if (!db.prepare('PRAGMA table_info(bq_job_files)').all().some((c) => c.name === 'key_for')) db.exec("ALTER TABLE bq_job_files ADD COLUMN key_for TEXT NOT NULL DEFAULT 'mcq'");
if (startVersion < 16) db.exec('PRAGMA user_version = 16');
// 17 = （已弃用）曾用于独立的“题库测试”页面，现在改为直接在“新建测试”里从题库选题；这三张表不再使用，保留只是为了不改动已升级的数据库
db.exec(`
CREATE TABLE IF NOT EXISTS bq_tests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_by INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  time_limit_minutes INTEGER,                   -- 空 = 不限时
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bq_tests_owner ON bq_tests (created_by, updated_at);
CREATE TABLE IF NOT EXISTS bq_test_items (
  test_id INTEGER NOT NULL REFERENCES bq_tests(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES bq_questions(id) ON DELETE CASCADE,
  pos INTEGER NOT NULL,
  PRIMARY KEY (test_id, question_id)
);
CREATE TABLE IF NOT EXISTS bq_test_students (
  test_id INTEGER NOT NULL REFERENCES bq_tests(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  assigned_at TEXT NOT NULL,
  PRIMARY KEY (test_id, student_id)
);
`);
if (startVersion < 17) db.exec('PRAGMA user_version = 17');
// 18 = 题库测试的 AI 自动评分结果：学生提交后自动评分，结果（英文）给家长回看
db.exec(`
CREATE TABLE IF NOT EXISTS bq_ai_results (
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  bank_question_id INTEGER NOT NULL REFERENCES bq_questions(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending','running','ok','error')),
  result TEXT NOT NULL DEFAULT '',          -- JSON：和“AI 评分试验”同一格式（含薄弱知识点和推荐题）
  error TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (assessment_id, bank_question_id)
);
`);
if (startVersion < 18) db.exec('PRAGMA user_version = 18');
// 19 = 题库每题预计用时（分钟）及来源：ai（AI 估计）/ rule（按题型和满分的规则估算）/ admin（管理员改的）
for (const [col, ddl] of [['est_minutes', 'INTEGER'], ['est_source', "TEXT NOT NULL DEFAULT ''"]]) {
  if (!db.prepare('PRAGMA table_info(bq_questions)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE bq_questions ADD COLUMN ${col} ${ddl}`);
}
if (startVersion < 19) {   // 老题先按规则补一个估计值（不调用 AI）
  for (const r of db.prepare("SELECT id, qtype, part_count, max_score FROM bq_questions WHERE est_minutes IS NULL").all()) {
    const parts = r.part_count || 1;
    const m = r.qtype === 'mcq' ? Math.max(1, Math.round(parts * 1.5)) : Math.min(30, Math.max(6, r.max_score ? Math.round(r.max_score * 1.6) : 15));
    db.prepare("UPDATE bq_questions SET est_minutes = ?, est_source = 'rule' WHERE id = ?").run(m, r.id);
  }
  db.exec('PRAGMA user_version = 19');
}
// 20 = 每日练习：家长排每周的练习时段（每天一个）和题库；每天一次练习（pr_sessions）里的题（pr_items）；AI 的每日 / 每周总结
db.exec(`
CREATE TABLE IF NOT EXISTS pr_banks (          -- 某一周（周一开始）可用来练习的题库
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  week_start TEXT NOT NULL,
  bank_id INTEGER NOT NULL REFERENCES bq_banks(id) ON DELETE CASCADE,
  PRIMARY KEY (student_id, week_start, bank_id)
);
CREATE TABLE IF NOT EXISTS pr_days (           -- 某一天可以练习的时段（学生当地时间）；没有记录 = 当天不练习
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  start_hm TEXT NOT NULL,
  end_hm TEXT NOT NULL,
  PRIMARY KEY (student_id, day)
);
CREATE TABLE IF NOT EXISTS pr_sessions (       -- 某天的一次练习
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','submitted')),
  start_hm TEXT NOT NULL,
  end_hm TEXT NOT NULL,
  budget_minutes INTEGER NOT NULL,
  picked_by TEXT NOT NULL DEFAULT 'program',   -- ai | program
  pick_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  started_at TEXT,
  submitted_at TEXT,
  UNIQUE (student_id, day)
);
CREATE TABLE IF NOT EXISTS pr_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES pr_sessions(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES bq_questions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  answer_text TEXT NOT NULL DEFAULT '',
  seconds INTEGER NOT NULL DEFAULT 0,
  grade_status TEXT NOT NULL DEFAULT '' CHECK (grade_status IN ('','pending','running','ok','error')),
  result TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  UNIQUE (session_id, question_id)
);
CREATE TABLE IF NOT EXISTS pr_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('daily','weekly')),
  period TEXT NOT NULL,                        -- daily：日期；weekly：这一周周一的日期
  content TEXT NOT NULL,                       -- JSON（英文）
  model TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (student_id, kind, period)
);
`);
if (!db.prepare('PRAGMA table_info(pr_sessions)').all().some((c) => c.name === 'cur_pos')) db.exec('ALTER TABLE pr_sessions ADD COLUMN cur_pos INTEGER NOT NULL DEFAULT 0');   // 21 = 学生做到第几题（退出后回来从这里继续）
if (startVersion < 20) db.exec('PRAGMA user_version = 20');
if (!db.prepare('PRAGMA table_info(pr_items)').all().some((c) => c.name === 'carried')) db.exec('ALTER TABLE pr_items ADD COLUMN carried INTEGER NOT NULL DEFAULT 0');   // 22 = 这道题是前几次没做完、顺延过来的
if (startVersion < 21) db.exec('PRAGMA user_version = 21');
// 23 = 对话导入：草稿（bq_jobs.draft）、草稿条目（AI 识别 + 管理员矫正的结果，确认后才合并成题）、对话记录
if (!db.prepare('PRAGMA table_info(bq_jobs)').all().some((c) => c.name === 'draft')) {
  db.exec("ALTER TABLE bq_jobs ADD COLUMN draft INTEGER NOT NULL DEFAULT 0");
  db.exec("ALTER TABLE bq_jobs ADD COLUMN draft_state TEXT NOT NULL DEFAULT ''");   // '' | review | merged
}
db.exec(`
CREATE TABLE IF NOT EXISTS bq_draft_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES bq_jobs(id) ON DELETE CASCADE,
  qfile INTEGER NOT NULL REFERENCES bq_job_files(id) ON DELETE CASCADE,
  rfile INTEGER REFERENCES bq_job_files(id) ON DELETE SET NULL,
  year INTEGER,
  number TEXT NOT NULL DEFAULT '',
  qtype TEXT NOT NULL DEFAULT 'mcq',
  src TEXT NOT NULL DEFAULT 'ai',            -- ai | program | admin | chat
  skip INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bq_di_job ON bq_draft_items (job_id);
CREATE TABLE IF NOT EXISTS bq_draft_msgs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES bq_jobs(id) ON DELETE CASCADE,
  who TEXT NOT NULL,                          -- admin | ai
  text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bq_dm_job ON bq_draft_msgs (job_id);
`);
if (startVersion < 22) db.exec('PRAGMA user_version = 22');
// 24 = 每日练习“加练”：当天做完后家长可加 30 / 60 / 120 分钟，新题追加到当天的练习里（extra=1），学生交卷后一并评分
if (!db.prepare('PRAGMA table_info(pr_items)').all().some((c) => c.name === 'extra')) db.exec('ALTER TABLE pr_items ADD COLUMN extra INTEGER NOT NULL DEFAULT 0');
if (!db.prepare('PRAGMA table_info(pr_sessions)').all().some((c) => c.name === 'extra_minutes')) db.exec('ALTER TABLE pr_sessions ADD COLUMN extra_minutes INTEGER NOT NULL DEFAULT 0');
if (startVersion < 23) db.exec('PRAGMA user_version = 23');
// 25 = 题库合并：合并任务、查重分组（同文件 / 文字相同 / AI 判断 / 疑似）和成员
db.exec(`
CREATE TABLE IF NOT EXISTS bq_merges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  bank_ids TEXT NOT NULL,                      -- JSON：参与合并的题库
  status TEXT NOT NULL DEFAULT 'review' CHECK (status IN ('review','done')),
  new_bank_id INTEGER REFERENCES bq_banks(id) ON DELETE SET NULL,
  stats TEXT NOT NULL DEFAULT '{}',
  result TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bq_merge_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merge_id INTEGER NOT NULL REFERENCES bq_merges(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('same_file','same_text','ai','suspect')),
  decision TEXT NOT NULL DEFAULT 'merge' CHECK (decision IN ('merge','keep_all')),
  keeper INTEGER,
  reason TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS bq_merge_members (
  group_id INTEGER NOT NULL REFERENCES bq_merge_groups(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES bq_questions(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, question_id)
);
`);
if (startVersion < 24) db.exec('PRAGMA user_version = 24');
// 26 = 经验库（切分题库时的问题和办法）；切分实验用的隐藏题库（bq_banks.experiment）；导入是否使用经验库（bq_jobs.use_exp）
db.exec(`
CREATE TABLE IF NOT EXISTS bq_experiences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('hint','rule')),
  stage TEXT NOT NULL DEFAULT 'all' CHECK (stage IN ('all','organize','analyze','chat')),
  subject TEXT NOT NULL DEFAULT '',            -- 空 = 所有科目
  body TEXT NOT NULL,                          -- hint：英文提示；rule：JSON 规则
  enabled INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'admin',        -- seed | admin | import | experiment
  note TEXT NOT NULL DEFAULT '',
  hits INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);
if (!db.prepare('PRAGMA table_info(bq_banks)').all().some((c) => c.name === 'experiment')) db.exec('ALTER TABLE bq_banks ADD COLUMN experiment INTEGER NOT NULL DEFAULT 0');
if (!db.prepare('PRAGMA table_info(bq_jobs)').all().some((c) => c.name === 'use_exp')) db.exec('ALTER TABLE bq_jobs ADD COLUMN use_exp INTEGER NOT NULL DEFAULT 1');
if (startVersion < 25) db.exec('PRAGMA user_version = 25');
// 27 = 实验账号：accounts.lab = 1 的账号（库里类型仍是 support，程序里当作 'lab' 角色），只能进切分实验页
if (!db.prepare('PRAGMA table_info(accounts)').all().some((c) => c.name === 'lab')) db.exec('ALTER TABLE accounts ADD COLUMN lab INTEGER NOT NULL DEFAULT 0');
if (startVersion < 26) db.exec('PRAGMA user_version = 26');
if (startVersion < 27) db.exec('PRAGMA user_version = 27');

 // 2 = 加入每题回答 PDF 与评分；3 = 加入每题权重（都只是新增表，不改旧数据）

// 事务辅助：fn 抛异常则回滚
function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (e) { /* ignore */ }
    throw err;
  }
}

function audit(actorName, action, targetName, detail) {
  db.prepare('INSERT INTO audit_log (ts, actor_name, action, target_name, detail) VALUES (?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), actorName || null, action, targetName || null, detail || null);
}

module.exports = { db, transaction, audit };
