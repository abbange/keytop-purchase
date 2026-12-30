/**
 * 키탑 구매요청 — 쿠팡 주문 메일 → Supabase 동기화
 * abbange1026@gmail.com 계정의 Google Apps Script 로 실행합니다.
 *
 * 설치 (한 번만):
 *  1) script.google.com → 새 프로젝트 → 이 파일 내용 전체 붙여넣기 → 저장
 *  2) 왼쪽 "프로젝트 설정(톱니)" → 스크립트 속성 → 다음 두 개 추가
 *       SUPABASE_URL  = https://vnjugwwtzarfcdgqwnvr.supabase.co
 *       SUPABASE_KEY  = (앱의 publishable key)
 *       INGEST_SECRET = (DB settings 테이블의 ingest_secret 값)
 *  3) 함수 선택에서 syncCoupangOrders 를 고르고 ▶ 실행 → Gmail 권한 허용
 *  4) 왼쪽 "트리거(시계)" → 트리거 추가 → syncCoupangOrders / 시간 기반 / 분 단위 / 10분마다 → 저장
 *
 * 자동 백업 (키탑 워크스페이스 전체 데이터 → 이 계정의 구글 드라이브):
 *  5) 스크립트 속성에 BACKUP_SECRET 추가
 *  6) 함수 선택에서 backupWorkspace 를 고르고 ▶ 실행 → 드라이브 권한 허용 (첫 백업이 바로 만들어짐)
 *  7) 트리거 추가 → backupWorkspace / 시간 기반 / 일 단위 / 오전 3시~4시 → 저장
 *  보관: 매일 백업 30일 + 매월 1일 백업은 1년. 드라이브 폴더 "키탑 워크스페이스 백업"
 */

const LABEL = 'keytop-synced';
const QUERY = 'from:noreply@e.coupang.com subject:주문하신 newer_than:30d -label:' + LABEL;

function syncCoupangOrders() {
  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty('SUPABASE_URL'), key = props.getProperty('SUPABASE_KEY'), secret = props.getProperty('INGEST_SECRET');
  if (!url || !key || !secret) throw new Error('스크립트 속성(SUPABASE_URL, SUPABASE_KEY, INGEST_SECRET)을 먼저 설정하세요');

  const label = GmailApp.getUserLabelByName(LABEL) || GmailApp.createLabel(LABEL);
  const threads = GmailApp.search(QUERY, 0, 50);
  const rows = [], done = [];

  threads.forEach(t => t.getMessages().forEach(m => {
    if (m.getFrom().indexOf('coupang.com') < 0) return;
    const parsed = parseOrderMail(m.getPlainBody(), m.getSubject(), m.getDate());
    if (parsed) { rows.push(parsed); done.push(t); }
  }));

  if (rows.length) {
    const res = UrlFetchApp.fetch(url + '/rest/v1/rpc/ingest_payments', {
      method: 'post', contentType: 'application/json',
      headers: { apikey: key, Authorization: 'Bearer ' + key },
      payload: JSON.stringify({ p_secret: secret, p_rows: rows }), muteHttpExceptions: true
    });
    if (res.getResponseCode() >= 300) throw new Error('Supabase 오류 ' + res.getResponseCode() + ': ' + res.getContentText());
    Logger.log('보낸 주문 %s건, 새로 저장 %s건', rows.length, res.getContentText());
  }
  done.forEach(t => t.addLabel(label));
}

/** 쿠팡 "주문하신 내역을 확인해주세요" 메일 본문 파싱 */
function parseOrderMail(body, subject, date) {
  const text = body.replace(/\r/g, '');
  const keyM = text.match(/pageKey=(\d+)/);
  const totalM = text.match(/총 결제금액\s*([\d,]+)\s*원/);
  if (!keyM || !totalM) return null;

  // 상품 줄: "상품명 쿠팡가 수량 구매금액 판매자" 헤더 다음부터 "결제 정보" 전까지
  const items = [];
  const sec = text.split(/구매 상세내역[^\n]*\n/)[1];
  if (sec) {
    sec.split(/\n결제 정보/)[0].split('\n').forEach(line => {
      // 예: "화이트 오 마이 탐폰, 슈퍼, 12개입, 4개 22,400원 1 *22,400원* 쿠팡(주)"
      const m = line.match(/^(.*?)\s+([\d,]+)원\s+(\d+)\s+\*?([\d,]+)원\*?\s+(.*)$/);
      if (m) items.push({ name: m[1].trim(), unit: num(m[2]), qty: Number(m[3]), amount: num(m[4]), seller: m[5].trim() });
    });
  }
  const dateM = text.match(/Date:\s*(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일/);  // 전달 메일일 때
  const d = dateM ? new Date(+dateM[1], +dateM[2] - 1, +dateM[3]) : date;
  const ordered_at = Utilities.formatDate(d, 'Asia/Seoul', 'yyyy-MM-dd');

  return { order_key: keyM[1], ordered_at, total_amount: num(totalM[1]), items, subject };
}

function num(s) { return Number(String(s).replace(/[^\d]/g, '')) || 0; }

/** 파서 테스트용 (실행 → 로그 확인) */
function testParser() {
  const sample = '구매 상세내역 쿠팡가 수량 구매금액 판매자\n화이트 오 마이 탐폰, 슈퍼, 12개입, 4개 22,400원 1 *22,400원* 쿠팡(주)\n\n결제 정보\n상품 가격 22,400원\n총 결제금액 21,250원\n<https://link.coupang.com/re/MYORDERDETAIL?pageKey=4104616002283>';
  Logger.log(JSON.stringify(parseOrderMail(sample, '[쿠팡] 테스트', new Date())));
}


// ===================== 자동 백업 =====================
const BACKUP_FOLDER = '키탑 워크스페이스 백업';
function backupWorkspace() {
  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty('SUPABASE_URL'), key = props.getProperty('SUPABASE_KEY'), secret = props.getProperty('BACKUP_SECRET');
  if (!url || !key || !secret) throw new Error('스크립트 속성(SUPABASE_URL, SUPABASE_KEY, BACKUP_SECRET)을 먼저 설정하세요');
  const call = (fn, body) => {
    const r = UrlFetchApp.fetch(url + '/rest/v1/rpc/' + fn, { method: 'post', contentType: 'application/json',
      headers: { apikey: key, Authorization: 'Bearer ' + key }, payload: JSON.stringify(body), muteHttpExceptions: true });
    if (r.getResponseCode() >= 300) throw new Error(fn + ' 실패 ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 300));
    return r.getContentText();
  };
  const text = call('backup_dump', { p_secret: secret });
  const data = JSON.parse(text);
  if (!data || !data.tables || !data.counts) throw new Error('백업 내용이 비정상입니다');

  const it = DriveApp.getFoldersByName(BACKUP_FOLDER);
  const folder = it.hasNext() ? it.next() : DriveApp.createFolder(BACKUP_FOLDER);
  const stamp = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd_HHmm');
  // createFile(이름, 내용, 종류)은 10MB를 넘으면 실패하므로 압축해서 저장
  const name = 'keytop-backup-' + stamp + '.json.gz';
  const gz = Utilities.gzip(Utilities.newBlob(text, 'application/json', 'backup.json'), name);
  const saved = folder.createFile(gz);
  // 저장한 파일을 다시 열어 온전한지 확인한 뒤에만 성공으로 적는다
  const back = JSON.parse(Utilities.ungzip(saved.getBlob().setContentType('application/x-gzip')).getDataAsString('UTF-8'));
  if (JSON.stringify(back.counts) !== JSON.stringify(data.counts)) throw new Error('저장한 백업을 다시 읽어 보니 내용이 다릅니다: ' + name);

  // 보관 정리: 30일 지난 것 삭제(휴지통), 단 매월 1일 백업은 1년 보관
  const now = Date.now(), files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next(), m = f.getName().match(/^keytop-backup-(\d{4})-(\d{2})-(\d{2})/);
    if (!m) continue;
    const age = (now - f.getDateCreated().getTime()) / 86400000;
    const monthly = m[3] === '01';
    if ((!monthly && age > 30) || (monthly && age > 366)) f.setTrashed(true);
  }
  call('backup_mark', { p_secret: secret, p_file: name, p_bytes: gz.getBytes().length, p_counts: data.counts });
  Logger.log('백업 완료: %s (%s bytes) %s', name, gz.getBytes().length, JSON.stringify(data.counts));
}
