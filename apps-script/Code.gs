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
