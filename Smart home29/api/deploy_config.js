/**
 * Vercel Serverless Function: /api/deploy_config
 * Securely updates DEFAULT_CCTV_TUNNEL_URL in GitHub repo to trigger automatic Vercel Deployment
 */

// In-Memory Rate Limiter (Protects against deploy spam)
let lastDeployTime = 0;
const DEPLOY_COOLDOWN_MS = 60000; // 60 seconds

// Security Configuration
const GITHUB_REPO_OWNER = process.env.GITHUB_REPO_OWNER || 'P00mphakan';
const GITHUB_REPO_NAME = process.env.GITHUB_REPO_NAME || 'smarthome29';
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
const OWNER_PASSCODE = process.env.OWNER_PASSCODE || '515395';

function isValidHttpsUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  const trimmed = urlStr.trim();
  if (trimmed.length > 150) return false;
  // Strict regex: must start with https://, valid hostname, optional port, no quotes or dangerous characters
  const re = /^https:\/\/[a-zA-Z0-9]([a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?)*(:\d{1,5})?$/;
  return re.test(trimmed);
}

module.exports = async (req, res) => {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization'
  );

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, error: 'Method Not Allowed (Only POST supported)' });
  }

  try {
    const body = req.body || {};
    const { cctv_tunnel_url, passcode, pin, github_token } = body;

    // 1. SECURITY LAYER: Passcode Authorization
    const authHeader = req.headers.authorization || '';
    const bearerPass = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const submittedPasscode = (passcode || pin || bearerPass || '').trim();

    if (submittedPasscode !== OWNER_PASSCODE) {
      return res.status(401).json({
        success: false,
        error: 'รหัส Passcode ไม่ถูกต้อง ไม่ได้รับอนุญาตให้แก้ไขค่าถาวรบน Vercel'
      });
    }

    // 2. SECURITY LAYER: URL Format Validation & Sanitization
    if (!cctv_tunnel_url) {
      return res.status(400).json({ success: false, error: 'กรุณาระบุ cctv_tunnel_url' });
    }

    const cleanUrl = cctv_tunnel_url.trim().replace(/\/+$/, '').replace(/\/(snapshot|video)\/outdoor$/i, '').replace(/\/status$/i, '');
    if (!isValidHttpsUrl(cleanUrl)) {
      return res.status(400).json({
        success: false,
        error: 'URL ไม่ถูกต้อง ต้องเป็นรูปแบบ HTTPS เท่านั้น (เช่น https://xxxx.trycloudflare.com)'
      });
    }

    // 3. SECURITY LAYER: Rate Limiting (Cooldown 60s)
    const now = Date.now();
    const timeSinceLast = now - lastDeployTime;
    if (timeSinceLast < DEPLOY_COOLDOWN_MS) {
      const waitSec = Math.ceil((DEPLOY_COOLDOWN_MS - timeSinceLast) / 1000);
      return res.status(429).json({
        success: false,
        error: `ระบบอยู่ในช่วง Cooldown เพื่อป้องกันการ Deploy ซ้ำซ้อน กรุณารออีก ${waitSec} วินาที`
      });
    }

    // 4. SECURITY LAYER: GitHub Token Resolution
    const activeToken = (process.env.GITHUB_TOKEN || github_token || '').trim();
    if (!activeToken) {
      return res.status(400).json({
        success: false,
        needs_token: true,
        error: 'ยังไม่ได้ตั้งค่า GitHub Token กรุณากรอก GitHub Personal Access Token (PAT) ที่มีสิทธิ์เขียน Repo ในหน้าตั้งค่า หรือตั้งค่า GITHUB_TOKEN ใน Vercel Environment Variables'
      });
    }

    // 5. FETCH CURRENT index.html FROM GITHUB
    const fileApiUrl = `https://api.github.com/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/contents/index.html?ref=${GITHUB_BRANCH}`;
    const getRes = await fetch(fileApiUrl, {
      headers: {
        'Authorization': `Bearer ${activeToken}`,
        'Accept': 'application/vnd.github+json',
        'User-Agent': 'Home29-Deploy-Agent'
      }
    });

    if (!getRes.ok) {
      if (getRes.status === 401 || getRes.status === 403) {
        return res.status(403).json({ success: false, error: 'GitHub Token ไม่มีสิทธิ์เข้าถึงหรือหมดอายุ กรุณาตรวจสอบสิทธิ์ repo/contents:write' });
      }
      if (getRes.status === 404) {
        return res.status(404).json({ success: false, error: `ไม่พบ repository หรือไฟล์ index.html บน GitHub (${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME})` });
      }
      const errTxt = await getRes.text();
      return res.status(500).json({ success: false, error: `GitHub API error: ${getRes.status} ${errTxt}` });
    }

    const fileData = await getRes.json();
    const currentSha = fileData.sha;
    const currentContent = Buffer.from(fileData.content, 'base64').toString('utf-8');

    // 6. SURGICALLY UPDATE DEFAULT CCTV TUNNEL URL IN index.html
    let updatedContent = currentContent;

    // Update DEFAULT_CCTV_TUNNEL_URL constant
    const defaultUrlRegex = /const\s+DEFAULT_CCTV_TUNNEL_URL\s*=\s*['"][^'"]+['"];/g;
    updatedContent = updatedContent.replace(defaultUrlRegex, `const DEFAULT_CCTV_TUNNEL_URL = '${cleanUrl}';`);

    // Update DEFAULT_OWNER_CONFIG.cctv URLs
    const ownerConfigCctvRegex = /cctv:\s*\{\s*tunnel_url:\s*['"][^'"]+['"],\s*status_url:\s*['"][^'"]+['"],\s*outdoor_url:\s*['"][^'"]+['"],\s*video_url:\s*['"][^'"]+['"],\s*refresh_interval:\s*(\d+)\s*\}/;
    updatedContent = updatedContent.replace(ownerConfigCctvRegex, `cctv: {\n        tunnel_url: '${cleanUrl}',\n        status_url: '${cleanUrl}/status',\n        outdoor_url: '${cleanUrl}/snapshot/outdoor',\n        video_url: '${cleanUrl}/video/outdoor',\n        refresh_interval: $1\n      }`);

    // Update placeholder in modal
    const placeholderRegex = /id="cfgCctvOutdoorUrl"\s+placeholder="เช่น\s+https:\/\/[^'"]+"/g;
    updatedContent = updatedContent.replace(placeholderRegex, `id="cfgCctvOutdoorUrl" placeholder="เช่น ${cleanUrl}"`);

    // Update label URLs in modal
    updatedContent = updatedContent.replace(/id="lblCctvStatusUrl"[^>]*>https:\/\/[^<]+<\/span>/g, `id="lblCctvStatusUrl" style="color: #38bdf8;">${cleanUrl}/status</span>`);
    updatedContent = updatedContent.replace(/id="lblCctvSnapUrl"[^>]*>https:\/\/[^<]+<\/span>/g, `id="lblCctvSnapUrl" style="color: #34d399;">${cleanUrl}/snapshot/outdoor</span>`);
    updatedContent = updatedContent.replace(/id="lblCctvVideoUrl"[^>]*>https:\/\/[^<]+<\/span>/g, `id="lblCctvVideoUrl" style="color: #c084fc;">${cleanUrl}/video/outdoor</span>`);

    if (updatedContent === currentContent) {
      return res.status(200).json({
        success: true,
        already_up_to_date: true,
        message: 'URL นี้เป็นค่าถาวรบน Vercel อยู่แล้ว ไม่จำเป็นต้อง Deploy ซ้ำ'
      });
    }

    // 7. COMMIT & PUSH TO GITHUB VIA PUT API
    const newBase64Content = Buffer.from(updatedContent, 'utf-8').toString('base64');
    const commitMessage = `chore(cctv): update tunnel url to ${cleanUrl} via Owner CMS`;

    const putRes = await fetch(fileApiUrl, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${activeToken}`,
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'Home29-Deploy-Agent'
      },
      body: JSON.stringify({
        message: commitMessage,
        content: newBase64Content,
        sha: currentSha,
        branch: GITHUB_BRANCH
      })
    });

    if (!putRes.ok) {
      const putErr = await putRes.text();
      return res.status(500).json({ success: false, error: `GitHub Commit Failed: ${putRes.status} ${putErr}` });
    }

    const putData = await putRes.json();
    lastDeployTime = Date.now();

    return res.status(200).json({
      success: true,
      commit_sha: putData.commit?.sha || 'ok',
      cctv_tunnel_url: cleanUrl,
      message: '🚀 บันทึกถาวรลง GitHub และเริ่ม Deploy บน Vercel เรียบร้อยแล้ว! ระบบจะอัปเดตทุกอุปกรณ์ใน ~20 วินาที'
    });

  } catch (err) {
    return res.status(500).json({
      success: false,
      error: `Internal Server Error: ${err.message}`
    });
  }
};
