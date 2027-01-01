// 원장 금고 편지함에 넣을 자료를 원장의 공개 열쇠(vault_meta.seal_pub)로 잠근다. 잠근 뒤에는 원장 금고에서만 풀린다.
// 쓰기: node tools/vault-seal.js <공개열쇠 base64 파일> < 자료.json   → insert 문을 출력한다. 자료 파일은 저장소에 두지 않는다.
// 자료: {"t":"rev","m":{"2026-12":123456789}}  달마다 EMR 총진료비(원)
//       {"t":"data","name":"이름","P":[{"name","L":[{"a","b","net","g"}]}],"cost":[…],"M":[[달,총 인건비,세전 합계,총진료비]…]}  달 = 연*12+월-1
const { webcrypto: { subtle }, webcrypto: C } = require('crypto'), fs = require('fs'), b = x => Buffer.from(x).toString('base64');
async function seal(pubB64, obj) {
  const pub = await subtle.importKey('spki', Buffer.from(pubB64.trim(), 'base64'), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const raw = C.getRandomValues(new Uint8Array(32)), iv = C.getRandomValues(new Uint8Array(12)), k = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
  return { wk: b(await subtle.encrypt({ name: 'RSA-OAEP' }, pub, raw)), iv: b(iv), data: b(await subtle.encrypt({ name: 'AES-GCM', iv }, k, Buffer.from(JSON.stringify(obj)))) };
}
module.exports = { seal };
if (require.main === module) (async () => { const pub = fs.readFileSync(process.argv[2], 'utf8'), o = JSON.parse(fs.readFileSync(0, 'utf8')), x = await seal(pub, o);
  console.error('공개 열쇠 지문 ' + Buffer.from(await subtle.digest('SHA-256', Buffer.from(pub.trim(), 'base64'))).toString('hex').slice(0, 16));
  console.log(`insert into vault_inbox(wk, iv, data) values ('${x.wk}', '${x.iv}', '${x.data}');`); })();
