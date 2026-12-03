// play_list — AI 노래 선물 작곡 서버 (구글 리리아 3.5, 쓴 만큼 결제)
// 주문(order) 1건 = 노래 3번(첫 곡 + 다시 만들기 2번)
const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const crypto = require('crypto');
admin.initializeApp();

const GEMINI_KEY = defineSecret('GEMINI_KEY');   // 구글 AI 스튜디오 키 (결제 연결된 유료 등급)
const TEST_CODE = defineSecret('TEST_CODE');     // 결제 연결 전 시험 코드
const TRIES = 3;
const MOOD = {
  ballad: '따뜻하고 감성적인 한국 발라드, 피아노와 부드러운 현악기',
  acoustic: '따뜻한 한국 어쿠스틱 팝, 어쿠스틱 기타 중심',
  bright: '밝고 신나는 한국 팝, 경쾌한 드럼과 박수 소리',
  piano: '피아노 한 대로만 연주하는 잔잔하고 따뜻한 발라드'
};

const clean = (a, n) => (Array.isArray(a) ? a : []).slice(0, n).map(x => String(x).replace(/[\[\]{}<>]/g, '').slice(0, 40)).filter(Boolean);

async function verifyPayment(body) {
  // TODO: 포트원 결제 확인 (imp_uid 조회 → 금액 4,900원·상태 paid 확인)
  return false;
}

async function compose(b) {
  const ly = b.ly || {};
  const v1 = clean(ly.v1, 6), c = clean(ly.c, 6), v2 = clean(ly.v2, 6);
  if (!v1.length || !c.length) throw new Error('lyrics');
  const mood = MOOD[b.md] || MOOD.ballad;
  const voice = b.vo === 'm' ? '따뜻한 남자 목소리' : '따뜻한 여자 목소리';
  const prompt = `${mood}, ${voice}가 한국어로 또박또박 부르는 약 2분 길이의 노래를 만들어 줘. ` +
    `선물로 보내는 노래라서 이름과 가사가 정확해야 해. 아래 가사의 단어를 바꾸거나 빼지 말고 그대로 불러 줘.\n\n` +
    `[Verse 1]\n${v1.join('\n')}\n\n[Chorus]\n${c.join('\n')}\n\n[Verse 2]\n${(v2.length ? v2 : v1).join('\n')}\n\n[Chorus]\n${c.join('\n')}`;
  const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/lyria-3.5:generateContent', {
    method: 'POST',
    headers: { 'x-goog-api-key': GEMINI_KEY.value(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['AUDIO', 'TEXT'] } })
  });
  if (!r.ok) throw new Error('lyria ' + r.status + ' ' + (await r.text()).slice(0, 300));
  const j = await r.json();
  const part = ((j.candidates || [])[0]?.content?.parts || []).find(p => p.inlineData && p.inlineData.data);
  if (!part) throw new Error('lyria no audio ' + JSON.stringify(j).slice(0, 300));
  const mime = part.inlineData.mimeType || 'audio/mpeg';
  return { buf: Buffer.from(part.inlineData.data, 'base64'), mime, ext: /wav/.test(mime) ? 'wav' : 'mp3' };
}

exports.song = onRequest(
  { region: 'asia-northeast3', secrets: [GEMINI_KEY, TEST_CODE], timeoutSeconds: 300, memory: '512MiB',
    cors: ['https://90mkr.github.io'], maxInstances: 5 },
  async (req, res) => {
    if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
    const b = req.body || {};
    const db = admin.firestore();
    try {
      if (b.act === 'order') {
        const paid = (b.code && b.code === TEST_CODE.value()) ? 'test' : (await verifyPayment(b)) ? 'card' : '';
        if (!paid) return res.status(403).json({ error: 'code' });
        const id = crypto.randomBytes(9).toString('base64url');
        await db.collection('orders').doc(id).set({ left: TRIES, paid, at: admin.firestore.FieldValue.serverTimestamp(), songs: [] });
        return res.json({ order: id, left: TRIES });
      }
      if (b.act === 'make') {
        const ref = db.collection('orders').doc(String(b.order || '').slice(0, 40));
        // 횟수 먼저 차감 (실패하면 돌려줌)
        const left = await db.runTransaction(async t => {
          const d = await t.get(ref);
          if (!d.exists || d.data().left <= 0) return -1;
          t.update(ref, { left: d.data().left - 1 });
          return d.data().left - 1;
        });
        if (left < 0) return res.status(403).json({ error: 'none' });
        try {
          const { buf, mime, ext } = await compose(b);
          const bucket = admin.storage().bucket();
          const path = `songs/${ref.id}/${Date.now()}.${ext}`, token = crypto.randomUUID();
          await bucket.file(path).save(buf, { contentType: mime, metadata: { metadata: { firebaseStorageDownloadTokens: token }, cacheControl: 'public,max-age=31536000' } });
          const url = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
          await ref.update({ songs: admin.firestore.FieldValue.arrayUnion(url) });
          return res.json({ url, left });
        } catch (e) {
          console.error(e);
          await ref.update({ left: admin.firestore.FieldValue.increment(1) });
          return res.status(500).json({ error: 'make' });
        }
      }
      return res.status(400).json({ error: 'act' });
    } catch (e) { console.error(e); return res.status(500).json({ error: 'server' }); }
  });
