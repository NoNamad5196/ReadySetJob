const bcrypt = require('bcryptjs');
const { openDatabase } = require('./connection');
const { migrate } = require('./migrate');
const {
  createEssay,
  saveEssayDraft,
  createEssayVersion,
  createMaterial,
  linkMaterialToEssay,
} = require('../services/essaysService');
const { getCurrentYearMonth, upsertMonthlyGoal } = require('../services/usersService');
const { createSpecItem, updateSpecStatus } = require('../services/specsService');

function formatDateOffset(daysOffset, base = new Date()) {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + daysOffset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function formatDateTimeOffset(daysOffset, timeStr = '14:00', base = new Date()) {
  return `${formatDateOffset(daysOffset, base)}T${timeStr.slice(0, 5)}`;
}

function formatMonthDay(monthOffset, dayOfMonth, base = new Date()) {
  const d = new Date(base.getFullYear(), base.getMonth() + monthOffset, Math.min(dayOfMonth, 28));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const COMPANIES_DATA = [
  ['토스', '핀테크·금융', 'https://toss.im/career', '사용자 경험 중심 프로덕트 문화와 빠른 실행력'],
  ['네이버', 'IT·포털·AI', 'https://recruit.navercorp.com', '검색·커머스·클라우드 웹 프론트엔드/백엔드'],
  ['카카오', 'IT·메신저·플랫폼', 'https://careers.kakao.com', '대규모 메시징 및 플랫폼 서비스 개발'],
  ['당근', '하이퍼로컬·커뮤니티', 'https://about.daangn.com', '지역 기반 커뮤니티 및 중고거래 서비스'],
  ['라인플러스', '글로벌 메신저·IT', 'https://careers.linecorp.com', '글로벌 메신저 플랫폼 엔지니어링'],
];

// Kept small on purpose: one card per board column reads at a glance in the demo.
const JOBS_DATA = [
  ['토스', '2026 하반기 Frontend Engineer 신입/주니어', 'Frontend Engineer', 'new_grad', 2, '제출 항목: 자기소개서 4문항, 포트폴리오(선택)', 1],
  ['카카오', '2026 신입 FE 개발자 공채', 'FE 개발자 (신입)', 'new_grad', 6, '온라인 코딩테스트 및 프론트엔드 과제 전형 포함', 1],
  ['당근', '프론트엔드 엔지니어 (중고거래 웹뷰) 인턴', 'Frontend Engineer Intern', 'intern', 5, '당근 웹뷰 사용성 개선 아이디어 정리', 0],
  ['네이버', '2026 신입 FE 엔지니어 공개채용', 'FE 엔지니어', 'new_grad', 3, 'CS 기초 및 웹 표준/브라우저 렌더링 심층 면접', 1],
  ['라인플러스', 'LINE Pay Web Developer 인턴', 'Web Developer Intern', 'intern', -12, '결제 보안 및 크로스브라우징', 0],
  ['토스', 'Toss NEXT Server Developer', 'Node.js Backend Developer', 'new_grad', -10, '실무형 서버 과제 전형 포함', 0],
];

// [jobIdx, stage, result, monthOffset, day, isRelative, isFavorite, hoursAgo, memo]
const APPS_SPEC = [
  [0, 'document', 'in_progress', 0, -3, true, 1, 6, '자기소개서 4번 문항 마무리 및 최종 퇴고 중'],
  [1, 'coding_test', 'in_progress', 0, -5, true, 0, 12, '이번 주 코딩테스트 응시 예정 (그래프·구현 복습)'],
  [2, 'assignment', 'in_progress', 0, -6, true, 0, 26, '과제 전형 안내 수령, 요구사항 분석 및 README 정리'],
  [3, 'interview1', 'in_progress', 0, -8, true, 1, 20, '서류·코테 통과, 이번 주 1차 기술면접 준비 중'],
  [4, 'final', 'passed', 0, -12, true, 0, 72, '인턴십 최종 합격 통보 수령'],
  [5, 'document', 'failed', -1, 18, false, 0, 120, '서류 전형 불합격, 서버 프로젝트 설명 보강 예정'],
];

// Bump when the demo dataset changes: AUTO_SEED rebuilds the demo account once on the next boot.
const DEMO_SEED_VERSION = '2026-12-12-reset-2';
const DEMO_EMAIL = 'demo@readysetjob.dev';
// The marker lives in external_cache (source/query_hash key-value) so no schema change is needed.
const MARKER_SOURCE = 'demo_seed';
const MARKER_KEY = 'version';

function readDemoSeedVersion(db) {
  const row = db
    .prepare('SELECT payload_json FROM external_cache WHERE source = ? AND query_hash = ?')
    .get(MARKER_SOURCE, MARKER_KEY);
  if (!row) return null;
  try {
    return JSON.parse(row.payload_json);
  } catch {
    return null;
  }
}

function writeDemoSeedVersion(db) {
  db.prepare('DELETE FROM external_cache WHERE source = ? AND query_hash = ?').run(MARKER_SOURCE, MARKER_KEY);
  db.prepare('INSERT INTO external_cache (source, query_hash, payload_json, fetched_at) VALUES (?, ?, ?, ?)')
    .run(MARKER_SOURCE, MARKER_KEY, JSON.stringify(DEMO_SEED_VERSION), Date.now());
}

// Used by AUTO_SEED: seeds when the demo account is missing or was built from an older dataset.
function ensureDemoSeed(db) {
  migrate(db);
  const demoUser = db.prepare('SELECT id FROM users WHERE email = ?').get(DEMO_EMAIL);
  if (!demoUser) {
    seed(db);
    return 'created';
  }
  if (readDemoSeedVersion(db) !== DEMO_SEED_VERSION) {
    seed(db);
    return 'refreshed';
  }
  return 'current';
}

function seed(db) {
  migrate(db);

  return db.transaction(() => {
    const demoEmail = DEMO_EMAIL;
    const existingUser = db.prepare('SELECT id FROM users WHERE email = ?').get(demoEmail);
    if (existingUser) db.prepare('DELETE FROM users WHERE id = ?').run(existingUser.id);

    const passwordHash = bcrypt.hashSync('demo1234!', 10);
    const userInfo = db
      .prepare('INSERT INTO users (email, password_hash, name, season_label) VALUES (?, ?, ?, ?)')
      .run(demoEmail, passwordHash, '김선우', '2026 하반기 취업 준비');
    const userId = Number(userInfo.lastInsertRowid);
    upsertMonthlyGoal(db, userId, { month: getCurrentYearMonth(), target: 10 });

    const insertCompany = db.prepare('INSERT INTO companies (user_id, name, industry, website, memo) VALUES (?, ?, ?, ?, ?)');
    const companyIds = {};
    for (const [name, industry, website, memo] of COMPANIES_DATA) {
      companyIds[name] = Number(insertCompany.run(userId, name, industry, website, memo).lastInsertRowid);
    }

    const insertJob = db.prepare(`
      INSERT INTO job_posts (user_id, company_id, title, position, employment_type, url, deadline, memo, is_bookmarked, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', ?))
    `);
    const jobIds = JOBS_DATA.map(([company, title, position, type, dlDays, memo, bookmarked], idx) =>
      Number(insertJob.run(userId, companyIds[company], title, position, type, COMPANIES_DATA.find((c) => c[0] === company)[2], formatDateOffset(dlDays), memo, bookmarked, `-${idx + 1} days`).lastInsertRowid)
    );

    const insertApp = db.prepare('INSERT INTO applications (user_id, job_post_id, stage, result, board_order, applied_at, memo, is_favorite) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const insertLog = db.prepare('INSERT INTO stage_logs (application_id, from_stage, to_stage, from_result, to_result, changed_at) VALUES (?, ?, ?, ?, ?, datetime(\'now\', ?))');
    const appIds = [];
    APPS_SPEC.forEach(([jobIdx, stage, result, mOff, dayVal, isRel, isFav, hoursAgo, memo], idx) => {
      const appliedAt = isRel ? formatDateOffset(dayVal) : formatMonthDay(mOff, dayVal);
      const appId = Number(insertApp.run(userId, jobIds[jobIdx], stage, result, idx, appliedAt, memo, isFav).lastInsertRowid);
      appIds.push(appId);
      insertLog.run(appId, null, 'document', null, 'in_progress', `-${hoursAgo + 48} hours`);
      if (stage !== 'document' || result !== 'in_progress') {
        const prevStage = stage === 'interview2' ? 'interview1' : stage === 'final' ? 'interview2' : 'document';
        insertLog.run(appId, prevStage, stage, 'in_progress', result, `-${hoursAgo} hours`);
      }
    });

    const insertEvent = db.prepare('INSERT INTO events (user_id, application_id, title, type, starts_at, memo) VALUES (?, ?, ?, ?, ?, ?)');
    insertEvent.run(userId, appIds[0], '토스 서류 마감 점검', 'deadline', formatDateTimeOffset(0, '18:00'), '자기소개서 맞춤법 및 제출 항목 최종 확인');
    insertEvent.run(userId, appIds[1], '카카오 신입 공채 코딩테스트', 'test', formatDateTimeOffset(1, '14:00'), '프로그래머스 환경 점검 및 신분증 준비');
    insertEvent.run(userId, appIds[3], '네이버 1차 기술면접', 'interview', formatDateTimeOffset(3, '15:00'), '화상 면접 링크 및 프로젝트 아키텍처 정리');
    insertEvent.run(userId, appIds[2], '당근 과제 제출 마감', 'deadline', formatDateTimeOffset(4, '18:00'), 'README 실행 방법 및 예외 처리 확인');

    const insertTodo = db.prepare('INSERT INTO todos (user_id, application_id, title, category, due_date, is_done, done_at) VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN datetime(\'now\', \'-3 hours\') ELSE NULL END)');
    const todayStr = formatDateOffset(0);
    insertTodo.run(userId, appIds[0], '토스 자기소개서 4번 문항 마무리', 'essay', todayStr, 0, 0);
    insertTodo.run(userId, appIds[1], '카카오 기출 2문제 풀기 (그래프, DP)', 'coding_test', todayStr, 0, 0);
    insertTodo.run(userId, appIds[3], '네이버 예상 질문 답변 정리', 'interview', formatDateOffset(2), 0, 0);
    insertTodo.run(userId, appIds[2], '당근 과제 README 작성', 'assignment', todayStr, 1, 1);

    const insertIQ = db.prepare('INSERT INTO interview_questions (user_id, application_id, question, source) VALUES (?, ?, ?, ?)');
    insertIQ.run(userId, appIds[3], '브라우저 렌더링 파이프라인에서 리플로우와 리페인트를 줄이기 위해 적용해 본 방법을 설명해 주세요.', 'manual');

    const mat1 = createMaterial(db, userId, { kind: 'project', title: '취업 지원 현황 및 자기소개서 버전 관리 웹 애플리케이션', period: '2026.03 ~ 2026.06', content: 'SQLite 트랜잭션과 불변 스냅샷 테이블을 설계하여 자기소개서 수정 이력을 보관하고 문항별 단어 비교(Diff) 기능을 구현했습니다.', tags: 'Node.js,Express,SQLite,EJS' });
    const mat2 = createMaterial(db, userId, { kind: 'experience', title: '학부 웹 개발 동아리 협업 프로젝트 리드', period: '2025.09 ~ 2026.02', content: '팀원들과 공통 API 에러 응답 규약과 통합 테스트를 먼저 작성하여 인터페이스 변경에 따른 수정 작업을 줄였습니다.', tags: '협업,프론트엔드,백엔드,테스트' });

    const tossEssay = createEssay(db, userId, {
      title: '토스 Frontend Engineer 자기소개서',
      application_id: appIds[0],
      questions: [
        { question: '토스에 지원한 동기와 프론트엔드 개발자로서 중요하게 생각하는 가치를 작성해 주세요.', char_limit: 1000, answer: '복잡한 절차를 직관적인 화면 흐름으로 풀어내는 토스의 제품 문화에 공감하여 지원했습니다. 학부 프로젝트에서 입력 폼의 검증 메시지와 포커스 이동을 다듬으며 사용자 경험을 개선한 경험이 있습니다.' },
        { question: '기술적 문제를 끝까지 파고들어 해결한 프로젝트 경험을 구체적으로 서술해 주세요.', char_limit: 1000, answer: '자기소개서 관리 웹 앱을 개발하며 이전 초안이 덮어써져 사라지는 문제를 해결하기 위해 버전 스냅샷 구조를 설계했습니다. 수정 시마다 새 버전을 생성하고 이전 버전과 비교할 수 있도록 구현했습니다.' },
        { question: '협업 과정에서 겪은 어려움을 소통과 실행으로 해결한 사례를 작성해 주세요.', char_limit: 800, answer: '라우터와 데이터베이스 계층의 역할이 섞여 테스트가 어려웠던 문제를 해결하기 위해 서비스 계층으로 SQL을 분리하고 통합 테스트를 작성해 팀원들과 동작 기준을 공유했습니다.' },
        { question: '입사 후 토스에서 기여하고 싶은 영역과 성장 계획을 적어 주세요.', char_limit: 800, answer: '' },
      ],
    });
    createEssayVersion(db, userId, { essayId: tossEssay.id, label: 'v1 초안 저장' });
    saveEssayDraft(db, userId, {
      essayId: tossEssay.id,
      answers: [
        { question_id: tossEssay.questions[0].id, answer: '복잡한 금융 절차를 직관적인 화면 흐름으로 풀어내는 토스의 제품 철학에 깊이 공감하여 지원했습니다. 학부 프로젝트에서 입력 폼 검증과 키보드 탐색 흐름을 개선하며 사용자가 막힘없이 과업을 완료하도록 돕는 프론트엔드의 가치를 배웠습니다.' },
        { question_id: tossEssay.questions[1].id, answer: '취업 준비생용 자기소개서 관리 서비스를 개발하며 초안 수정 중 이전 문장이 사라지는 문제를 해결하기 위해 불변(Immutable) 버전 스냅샷 구조와 단어 단위 비교(Diff) 기능을 설계해 적용했습니다.' },
        { question_id: tossEssay.questions[2].id, answer: '프론트엔드 화면과 백엔드 라우터 간 입력 검증 규칙이 어긋나는 문제를 해결하기 위해 상태 코드(422/404) 기준과 Supertest 시나리오를 먼저 문서화하고 공유했습니다.' },
        { question_id: tossEssay.questions[3].id, answer: '' },
      ],
    });
    createEssayVersion(db, userId, { essayId: tossEssay.id, label: 'v2 1~3번 문항 다듬기' });
    linkMaterialToEssay(db, userId, { essayId: tossEssay.id, materialId: mat1.id });
    linkMaterialToEssay(db, userId, { essayId: tossEssay.id, materialId: mat2.id });

    const naverEssay = createEssay(db, userId, {
      title: '네이버 신입 FE 엔지니어 자기소개서',
      application_id: appIds[3],
      questions: [
        { question: '본인이 주도적으로 설계하고 구현한 웹 프로젝트 경험을 설명해 주세요.', char_limit: 1000, answer: '외부 프레임워크에 의존하지 않고 Express와 EJS, 바닐라 자바스크립트로 지원 현황 보드와 자소서 에디터를 구현하며 웹 표준과 DOM 이벤트 흐름을 깊이 익혔습니다.' },
        { question: '웹 보안이나 데이터 무결성을 지키기 위해 고민했던 경험을 작성해 주세요.', char_limit: 1000, answer: '모든 사용자 쿼리에 소유권 조건을 강제하고 CSRF 토큰 검증과 엄격한 CSP 정책을 적용하여 안전한 웹 애플리케이션 구조를 구성했습니다.' },
      ],
    });
    createEssayVersion(db, userId, { essayId: naverEssay.id, label: 'v1 최종 제출본' });
    linkMaterialToEssay(db, userId, { essayId: naverEssay.id, materialId: mat1.id });

    createSpecItem(db, userId, {
      kind: 'certificate', title: '정보처리기사 필기', organizer: '한국산업인력공단', source: 'qnet', source_ref: 'demo-1320-4',
      source_url: 'https://www.q-net.or.kr', status: 'applied',
      event_date: formatDateOffset(2), result_date: formatDateOffset(26),
      memo: '기출 3회독 완료, 시험 전날 수험표·신분증 확인',
    });
    createSpecItem(db, userId, {
      kind: 'certificate', title: 'SQL 개발자(SQLD)', organizer: '한국데이터산업진흥원', source: 'dataq', source_ref: 'demo-sqld',
      apply_end: formatDateOffset(9), event_date: formatDateOffset(24),
    });
    const adsp = createSpecItem(db, userId, {
      kind: 'certificate', title: '데이터분석 준전문가(ADsP)', organizer: '한국데이터산업진흥원', source: 'manual',
      event_date: formatDateOffset(-40), result_date: formatDateOffset(-20),
    });
    updateSpecStatus(db, userId, adsp.id, 'passed');
    writeDemoSeedVersion(db);

    return { userId, demoEmail };
  })();
}

if (require.main === module) {
  require('dotenv').config();
  const db = openDatabase();
  const result = seed(db);
  db.close();
  console.log(`Seed completed for ${result.demoEmail} (user_id=${result.userId}).`);
}

module.exports = { seed, ensureDemoSeed, readDemoSeedVersion, DEMO_SEED_VERSION };
