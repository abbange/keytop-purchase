# 키탑 구매요청

키탑소아청소년과 직원 물품 구매요청 → 원장 결제 → 월별 정산 웹앱.

- 정적 페이지 1개(`index.html`) + Supabase 프로젝트 `keytop-purchase` (RPC 함수만 공개, 테이블 직접 접근 차단)
- 로그인: 직원 이름 + PIN (초기 원장 PIN은 설정에서 변경)
- GitHub Pages로 배포
