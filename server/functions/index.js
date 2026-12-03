// play_list — AI 노래 선물 작곡 서버 (일레븐랩스 Music v2.5)
// 주문(order) 1건 = 노래 3번(첫 곡 + 다시 만들기 2번)
const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');
const crypto = require('crypto');
admin.initializeApp();

const ELEVEN_KEY = defineSecret('ELEVEN_KEY');   // 일레븐랩스 API 키
const TEST_CODE = defineSecret('TEST_CODE');     // 결제 연결 전 시험 코드
const TRIES = 3;
const LEN = { v1: 28000, c: 30000, v2: 28000, c2: 34000 }; // 합계 2분

const clean = (a, n) => (Array.isArray(a) ? a : []).slice(0, n).map(x => String(x).replace(/[\[\]{}<>]/g, '').slice(0, 40)).filter(Boolean);

async function verifyPayment(body) {
  // TODO: 포트원 결제 확인 (imp_uid 조회 → 금액 4,900원·상태 paid 확인)
  return false;
}

exports.song = onRequest(
  { region: 'asia-northeast3', secrets: [ELEVEN_KEY, TEST_CODE], timeoutSeconds: 300, memory: '512MiB',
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
          const ly = b.ly || {};
          const v1 = clean(ly.v1, 6), c = clean(ly.c, 6), v2 = clean(ly.v2, 6);
          if (!v1.length || !c.length) throw new Error('lyrics');
          const styles = clean(b.styles, 6);
          const voice = b.vo === 'm' ? 'warm male vocal' : 'warm female vocal';
          const base = [...styles, voice, 'sung in Korean', 'clear Korean pronunciation'];
          const neg = ['english lyrics', 'rap', 'screaming', 'autotune'];
          const chunk = (lines, ms, extra) => ({ text: lines.join('\n'), duration_ms: ms, positive_styles: [...base, ...extra], negative_styles: neg, context_adherence: 'high' });
          const plan = { chunks: [
            chunk(v1, LEN.v1, ['verse', 'gentle start']),
            chunk(c, LEN.c, ['chorus', 'emotional lift']),
            chunk(v2.length ? v2 : v1, LEN.v2, ['second verse']),
            chunk(c, LEN.c2, ['final chorus', 'warm ending'])
          ] };
          const r = await fetch('https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128', {
            method: 'POST',
            headers: { 'xi-api-key': ELEVEN_KEY.value(), 'Content-Type': 'application/json' },
            body: JSON.stringify({ model_id: 'music_v2_5', composition_plan: plan })
          });
          if (!r.ok) throw new Error('eleven ' + r.status + ' ' + (await r.text()).slice(0, 300));
          const buf = Buffer.from(await r.arrayBuffer());
          const bucket = admin.storage().bucket();
          const path = `songs/${ref.id}/${Date.now()}.mp3`, token = crypto.randomUUID();
          await bucket.file(path).save(buf, { contentType: 'audio/mpeg', metadata: { metadata: { firebaseStorageDownloadTokens: token }, cacheControl: 'public,max-age=31536000' } });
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
