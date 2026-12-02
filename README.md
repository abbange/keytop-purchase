# 키탑 구매요청

키탑소아청소년과 직원 물품 구매요청 → 원장 결제 → 월별 정산 웹앱.

- 정적 페이지 1개(`index.html`) + Supabase 프로젝트 `keytop-purchase` (RPC 함수만 공개, 테이블 직접 접근 차단)
- 로그인: 직원 이름 + PIN (초기 원장 PIN은 설정에서 변경)
- GitHub Pages로 배포

## 쿠팡 결제내역 자동 연동
`apps-script/Code.gs` 를 쿠팡 가입 계정(abbange1026@gmail.com)의 Google Apps Script에 넣고 10분 트리거로 실행하면,
쿠팡 "주문하신 내역" 메일이 `payments` 테이블로 들어오고 앱(원장 계정)에서 요청과 매칭할 수 있다. 설치 순서는 파일 상단 주석 참조.
