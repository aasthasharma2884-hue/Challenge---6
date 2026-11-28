/* =============================================================
   CLEARAIR — app.js
   GenAI-powered air quality assistant
   Modules: LocationModule | AirQualityModule | GeminiModule
            UIModule | ParticleEngine | ImpactTracker
   ============================================================= */

'use strict';

// ═══════════════════════════════════════════════════════════════
// CONFIG & STATE
// ═══════════════════════════════════════════════════════════════
const CONFIG = {
  OPEN_METEO_AQ: 'https://air-quality-api.open-meteo.com/v1/air-quality',
  OPEN_METEO_GEO: 'https://geocoding-api.open-meteo.com/v1/search',
  GEMINI_API_BASE: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
  REFRESH_INTERVAL: 10 * 60 * 1000,
};

const STATE = {
  lat: null,
  lon: null,
  locationName: 'Unknown',
  aqiData: null,
  apiKey: localStorage.getItem('clearair_gemini_key') || '',
  profile: JSON.parse(localStorage.getItem('clearair_profile') || '{}'),
  chatHistory: [],
  adoptedActions: JSON.parse(localStorage.getItem('clearair_adopted') || '[]'),
  routineData: { morning: [], commute: [], evening: [] },
  activeTab: 'morning',
  refreshTimer: null,
};

// ═══════════════════════════════════════════════════════════════
// AQI METADATA
// ═══════════════════════════════════════════════════════════════
const AQI_LEVELS = [
  { max: 50, label: 'Good', color: '#00e676', risk: 'low', desc: 'Air quality is excellent. Perfect for outdoor activities.' },
  { max: 100, label: 'Moderate', color: '#ffeb3b', risk: 'low', desc: 'Acceptable, but sensitive individuals may notice mild effects.' },
  { max: 150, label: 'Sensitive Groups', color: '#ff9800', risk: 'medium', desc: 'Children, elderly, and those with respiratory conditions should limit outdoor time.' },
  { max: 200, label: 'Unhealthy', color: '#f44336', risk: 'high', desc: 'Everyone may begin to experience health effects. Avoid prolonged outdoor exertion.' },
  { max: 300, label: 'Very Unhealthy', color: '#9c27b0', risk: 'very-high', desc: 'Health alert! Serious health effects for everyone. Stay indoors.' },
  { max: 500, label: 'Hazardous', color: '#7b0000', risk: 'extreme', desc: 'Emergency conditions. Entire population is at risk. Do not go outside.' },
];

function getAQILevel(aqi) {
  return AQI_LEVELS.find(l => aqi <= l.max) || AQI_LEVELS[AQI_LEVELS.length - 1];
}

// ═══════════════════════════════════════════════════════════════
// PARTICLE ENGINE
// ═══════════════════════════════════════════════════════════════
const ParticleEngine = (() => {
  let canvas, ctx, particles = [], animFrame;

  function init() {
    canvas = document.getElementById('particle-canvas');
    if (!canvas) return;

    ctx = canvas.getContext('2d');
    resize();
    window.addEventListener('resize', resize);
    spawnParticles(60);
    animate();
  }

  function resize() {
    if (!canvas) return;
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  }

  function spawnParticles(count) {
    for (let i = 0; i < count; i++) {
      particles.push(createParticle(true));
    }
  }

  function createParticle(randomY = false) {
    const size = Math.random() * 3 + 0.5;
    return {
      x: Math.random() * canvas.width,
      y: randomY ? Math.random() * canvas.height : canvas.height + size,
      size,
      speedX: (Math.random() - 0.5) * 0.4,
      speedY: -(Math.random() * 0.5 + 0.15),
      opacity: Math.random() * 0.4 + 0.05,
      color: Math.random() > 0.5
        ? `rgba(${150 + Math.random() * 60}, ${140 + Math.random() * 40}, ${100 + Math.random() * 40},`
        : `rgba(80,100,${120 + Math.random() * 60},`,
    };
  }

  function animate() {
    if (!ctx || !canvas) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const density = STATE.aqiData ? Math.min(STATE.aqiData.aqi / 300, 1) : 0.3;

    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.x += p.speedX;
      p.y += p.speedY;

      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fillStyle = p.color + (p.opacity * density) + ')';
      ctx.fill();

      if (p.y < -p.size * 2) {
        particles[i] = createParticle(false);
      }
    }

    animFrame = requestAnimationFrame(animate);
  }

  return { init };
})();

// ═══════════════════════════════════════════════════════════════
// LOCATION MODULE
// ═══════════════════════════════════════════════════════════════
const LocationModule = (() => {
  async function detectByBrowser() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error('Geolocation not supported'));
        return;
      }

      navigator.geolocation.getCurrentPosition(
        async pos => {
          STATE.lat = pos.coords.latitude;
          STATE.lon = pos.coords.longitude;
          STATE.locationName = await reverseGeocode(STATE.lat, STATE.lon);

          resolve({
            lat: STATE.lat,
            lon: STATE.lon,
            name: STATE.locationName
          });
        },
        err => reject(err),
        { timeout: 8000 }
      );
    });
  }

  async function searchCity(cityName) {
    const url = `${CONFIG.OPEN_METEO_GEO}?name=${encodeURIComponent(cityName)}&count=1&language=en&format=json`;

    const res = await window.fetch(url);
    if (!res.ok) throw new Error('City search failed');

    const data = await res.json();

    if (!data.results || data.results.length === 0) {
      throw new Error('City not found');
    }

    const r = data.results[0];

    STATE.lat = r.latitude;
    STATE.lon = r.longitude;
    STATE.locationName = `${r.name}${r.admin1 ? ', ' + r.admin1 : ''}, ${r.country}`;

    return {
      lat: STATE.lat,
      lon: STATE.lon,
      name: STATE.locationName
    };
  }

  async function reverseGeocode(lat, lon) {
    const controller = new AbortController();

    const timeout = setTimeout(() => {
      controller.abort();
    }, 5000);

    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}`;

      const res = await window.fetch(url, {
        headers: { 'Accept-Language': 'en' },
        signal: controller.signal
      });

      if (!res.ok) throw new Error('Location lookup failed');

      const data = await res.json();
      const addr = data.address || {};

      return [
        addr.city || addr.town || addr.village,
        addr.state,
        addr.country
      ].filter(Boolean).join(', ') || `${lat.toFixed(2)}°, ${lon.toFixed(2)}°`;

    } catch (error) {
      console.log('Reverse geocoding unavailable:', error);
      return `${lat.toFixed(2)}°, ${lon.toFixed(2)}°`;
    } finally {
      clearTimeout(timeout);
    }
  }

  return { detectByBrowser, searchCity };
})();

// ═══════════════════════════════════════════════════════════════
// AIR QUALITY MODULE
// ═══════════════════════════════════════════════════════════════
const AirQualityModule = (() => {
  async function fetch(lat, lon) {
    const params = new URLSearchParams({
      latitude: lat,
      longitude: lon,
      current: 'us_aqi,pm2_5,pm10,nitrogen_dioxide,ozone,carbon_monoxide',
      timezone: 'auto',
    });

    const res = await window.fetch(`${CONFIG.OPEN_METEO_AQ}?${params}`);

    if (!res.ok) throw new Error('Failed to fetch air quality data');

    const data = await res.json();
    const c = data.current || {};

    return {
      aqi: c.us_aqi ?? 0,
      pm25: c.pm2_5 ?? 0,
      pm10: c.pm10 ?? 0,
      no2: c.nitrogen_dioxide ?? 0,
      o3: c.ozone ?? 0,
      co: c.carbon_monoxide ?? 0,
      time: c.time || new Date().toISOString(),
    };
  }

  return { fetch };
})();

// ═══════════════════════════════════════════════════════════════
// GEMINI MODULE
// ═══════════════════════════════════════════════════════════════
const GeminiModule = (() => {
  function buildSystemPrompt() {
    const { profile, locationName, aqiData } = STATE;
    const level = aqiData ? getAQILevel(aqiData.aqi) : null;

    const profileDesc = [
      profile.hasChildren ? 'infants/children' : null,
      profile.hasElderly ? 'elderly members (65+)' : null,
      profile.hasAsthma ? 'members with asthma/respiratory conditions' : null,
      profile.hasHeart ? 'members with heart conditions' : null,
    ].filter(Boolean);

    return `You are ClearAir, a friendly and expert environmental health assistant specialized in urban air pollution and winter smog. You help families protect their health, build low-emission routines, and understand the direct impact of their choices on health and the environment.

CURRENT CONTEXT:
- Location: ${locationName}
- Current AQI: ${aqiData ? aqiData.aqi : 'Unknown'} (${level ? level.label : 'Unknown'})
- PM2.5: ${aqiData ? aqiData.pm25.toFixed(1) : '--'} µg/m³
- PM10: ${aqiData ? aqiData.pm10.toFixed(1) : '--'} µg/m³
- NO₂: ${aqiData ? aqiData.no2.toFixed(1) : '--'} µg/m³
- Ozone: ${aqiData ? aqiData.o3.toFixed(1) : '--'} µg/m³
- Family profile: ${profileDesc.length > 0 ? profileDesc.join(', ') : 'general adult household'}
- Home type: ${profile.homeType || 'apartment'}
- Commute: ${profile.commuteType || 'car'}

GUIDELINES:
- Be warm, empathetic, and practical. Avoid jargon.
- Always explain WHY a recommendation matters (health impact).
- Tailor advice to the family profile above.
- Use specific numbers when relevant (e.g., "PM2.5 of ${aqiData ? aqiData.pm25.toFixed(0) : '?'} µg/m³ is ${aqiData && aqiData.pm25 > 25 ? 'above' : 'below'} the WHO daily guideline of 25 µg/m³").
- Keep responses concise but rich — 2-4 short paragraphs max unless generating a list.
- Use emoji sparingly for visual cues.
- When generating routines or tip lists, use a structured format with times/icons.`;
  }

  async function chat(userMessage) {
    if (!STATE.apiKey) throw new Error('No API key');

    // Build conversation contents
    const contents = [];
    const historySlice = STATE.chatHistory.slice(-12);
    for (const msg of historySlice) {
      contents.push({ role: msg.role, parts: [{ text: msg.text }] });
    }
    contents.push({ role: 'user', parts: [{ text: userMessage }] });

    const payload = {
      system_instruction: { parts: [{ text: buildSystemPrompt() }] },
      contents,
      generationConfig: { temperature: 0.75, maxOutputTokens: 900 },
    };

    // 30-second timeout via AbortController
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);

    let res;
    try {
      res = await window.fetch(`${CONFIG.GEMINI_API_BASE}?key=${STATE.apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (fetchErr) {
      if (fetchErr.name === 'AbortError') {
        throw new Error('Request timed out after 30 s. Check your connection.');
      }
      throw fetchErr;
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody?.error?.message || `API error ${res.status}`);
    }

    const data = await res.json();
    const reply = data.candidates?.[0]?.content?.parts?.[0]?.text || 'No response received.';

    STATE.chatHistory.push({ role: 'user', text: userMessage });
    STATE.chatHistory.push({ role: 'model', text: reply });

    return reply;
  }

  async function generateRoutine(period) {
    const prompt = `Generate a detailed low-emission ${period} routine for a family in ${STATE.locationName} where the current AQI is ${STATE.aqiData?.aqi ?? '?'} (${getAQILevel(STATE.aqiData?.aqi ?? 0).label}).

Format as a JSON array of objects with these fields:
- "time": approximate time (e.g., "7:00 AM")
- "action": short action description (max 12 words)
- "impact": environmental/health benefit (max 10 words)
- "icon": single relevant emoji

Include 5-7 items. The routine should minimize exposure to outdoor pollutants and reduce household emissions. Consider the family profile: ${JSON.stringify(STATE.profile)}.

Return ONLY valid JSON, no markdown, no explanation.`;

    const res = await chat(prompt);
    STATE.chatHistory.splice(-2);

    try {
      const cleaned = res.replace(/```json?/g, '').replace(/```/g, '').trim();
      return JSON.parse(cleaned);
    } catch {
      return [];
    }
  }

  async function generateTips() {
    const prompt = `Generate 5 indoor air quality improvement tips for a family home in ${STATE.locationName} where outdoor AQI is ${STATE.aqiData?.aqi ?? '?'}.

Format as a JSON array with:
- "icon": emoji
- "title": tip title (max 5 words)
- "text": explanation (max 25 words)
- "impact": "high" | "medium" | "low"

Return ONLY valid JSON.`;

    const res = await chat(prompt);
    STATE.chatHistory.splice(-2);

    try {
      const cleaned = res.replace(/```json?/g, '').replace(/```/g, '').trim();
      return JSON.parse(cleaned);
    } catch {
      return [];
    }
  }

  async function generateInitialBriefing() {
    const level = getAQILevel(STATE.aqiData?.aqi ?? 0);

    return chat(`Please give me a brief, friendly air quality briefing for ${STATE.locationName} right now. The AQI is ${STATE.aqiData?.aqi} (${level.label}), PM2.5 is ${STATE.aqiData?.pm25?.toFixed(1)} µg/m³. What should my family know and do today? Keep it to 3 short paragraphs.`);
  }

  async function generateAlternatives() {
    const prompt = `Generate 4 sustainable lifestyle alternatives for a family in ${STATE.locationName} with AQI ${STATE.aqiData?.aqi ?? '?'}. Focus on transport, heating, cooking, and outdoor protection.

Format as JSON array with:
- "icon_from": emoji (polluting option)
- "label_from": short label
- "icon_to": emoji (clean option)
- "label_to": short label
- "co2_saving": CO₂ saved string (e.g. "-2.1 kg CO₂/day")
- "health_benefit": short benefit string
- "action_key": unique key string (no spaces)

Return ONLY valid JSON.`;

    const res = await chat(prompt);
    STATE.chatHistory.splice(-2);

    try {
      const cleaned = res.replace(/```json?/g, '').replace(/```/g, '').trim();
      return JSON.parse(cleaned);
    } catch {
      return [];
    }
  }

  return {
    chat,
    generateRoutine,
    generateTips,
    generateInitialBriefing,
    generateAlternatives
  };
})();

// ═══════════════════════════════════════════════════════════════
// IMPACT TRACKER
// ═══════════════════════════════════════════════════════════════
const ImpactTracker = (() => {
  const impacts = {
    walk: { co2: 2.4, health: 20, label: '🚶 Chose walking over car' },
    heat: { co2: 3.8, health: 25, label: '⚡ Using heat pump today' },
    cook: { co2: 1.1, health: 15, label: '🍳 Cooking with induction' },
    mask: { co2: 0, health: 30, label: '😷 Wearing N95 mask outside' },
  };

  function adopt(actionKey) {
    if (STATE.adoptedActions.includes(actionKey)) return;

    STATE.adoptedActions.push(actionKey);
    localStorage.setItem('clearair_adopted', JSON.stringify(STATE.adoptedActions));

    updateUI();
    logAction(actionKey);
  }

  function unadopt(actionKey) {
    STATE.adoptedActions = STATE.adoptedActions.filter(a => a !== actionKey);
    localStorage.setItem('clearair_adopted', JSON.stringify(STATE.adoptedActions));
    updateUI();
  }

  function updateUI() {
    let totalCO2 = 0;
    let totalHealth = 0;

    for (const key of STATE.adoptedActions) {
      const imp = impacts[key] || { co2: 1, health: 10 };
      totalCO2 += imp.co2;
      totalHealth += imp.health;
    }

    const pct = Math.min(STATE.adoptedActions.length * 25, 100);

    const co2El = document.getElementById('impact-co2');
    const actionsEl = document.getElementById('impact-actions');
    const scoreEl = document.getElementById('impact-score');
    const pctEl = document.getElementById('impact-pct');
    const barEl = document.getElementById('impact-bar-fill');

    if (co2El) co2El.textContent = totalCO2.toFixed(1);
    if (actionsEl) actionsEl.textContent = STATE.adoptedActions.length;
    if (scoreEl) scoreEl.textContent = totalHealth;
    if (pctEl) pctEl.textContent = pct + '%';
    if (barEl) barEl.style.width = pct + '%';
  }

  function logAction(key) {
    const imp = impacts[key] || { label: '✅ ' + key };
    const log = document.getElementById('impact-actions-log');

    if (!log) return;

    const empty = log.querySelector('.log-empty');
    if (empty) empty.remove();

    const entry = document.createElement('div');
    entry.className = 'log-entry';
    entry.innerHTML = `<span class="log-entry-icon">✅</span>${imp.label}`;

    log.appendChild(entry);
  }

  function init() {
    for (const key of STATE.adoptedActions) {
      const btn = document.getElementById(`adopt-${key}`);

      if (btn) {
        btn.textContent = '✓ Adopted!';
        btn.classList.add('adopted');
        btn.closest('.alt-card')?.classList.add('adopted');
      }

      logAction(key);
    }

    updateUI();
  }

  return { adopt, unadopt, updateUI, init };
})();

// ═══════════════════════════════════════════════════════════════
// UI MODULE
// ═══════════════════════════════════════════════════════════════
const UIModule = (() => {

  // ── GAUGE ──
  function updateGauge(aqi) {
    const level = getAQILevel(aqi);
    const pct = Math.min(aqi / 300, 1);
    const circumf = 251.2;
    const offset = circumf - pct * circumf;
    const angle = -90 + pct * 180;

    const arc = document.getElementById('gauge-arc');
    const needle = document.getElementById('gauge-needle');
    const valEl = document.getElementById('gauge-value');
    const statusEl = document.getElementById('gauge-status');
    const descEl = document.getElementById('gauge-desc');

    if (arc) arc.style.strokeDashoffset = offset;
    if (needle) needle.style.transform = `rotate(${angle}deg)`;

    if (valEl) {
      valEl.textContent = aqi;
      valEl.style.color = level.color;
    }

    if (statusEl) {
      statusEl.textContent = level.label;
      statusEl.style.color = level.color;
    }

    if (descEl) descEl.textContent = level.desc;

    const dot = document.getElementById('nav-aqi-dot');
    const label = document.getElementById('nav-aqi-label');

    if (dot) dot.style.background = level.color;
    if (label) label.textContent = `AQI ${aqi} · ${level.label}`;
  }

  // ── POLLUTANTS ──
  function updatePollutants(data) {
    const pollutants = [
      { id: 'pm25', key: 'pm25', max: 150, unit: 'µg/m³', color: getBarColor(data.pm25, 25, 75, 150) },
      { id: 'pm10', key: 'pm10', max: 250, unit: 'µg/m³', color: getBarColor(data.pm10, 50, 150, 250) },
      { id: 'no2', key: 'no2', max: 400, unit: 'µg/m³', color: getBarColor(data.no2, 40, 200, 400) },
      { id: 'o3', key: 'o3', max: 240, unit: 'µg/m³', color: getBarColor(data.o3, 60, 120, 240) },
    ];

    for (const p of pollutants) {
      const valEl = document.getElementById(`val-${p.id}`);
      const barEl = document.getElementById(`bar-${p.id}`);

      if (valEl) valEl.textContent = data[p.key]?.toFixed(1) ?? '--';

      if (barEl) {
        const pct = Math.min((data[p.key] || 0) / p.max * 100, 100);
        barEl.style.width = pct + '%';
        barEl.style.background = p.color;
      }
    }
  }

  function getBarColor(val, low, mid, high) {
    if (val <= low) return '#00e676';
    if (val <= mid) return '#ffab00';
    if (val <= high) return '#f44336';
    return '#9c27b0';
  }

  // ── HEALTH RISKS ──
  function updateHealthRisks(aqi) {
    const level = getAQILevel(aqi);

    const risks = {
      children: {
        low: { msg: 'Safe for outdoor play. Great day!', level: 'Low Risk', color: '#00e676' },
        medium: { msg: 'Limit strenuous outdoor activity.', level: 'Caution', color: '#ffab00' },
        high: { msg: 'Keep children indoors. Use air purifier.', level: 'High Risk', color: '#f44336' },
        'very-high': { msg: 'No outdoor activity. Emergency N95 if must go out.', level: 'Danger', color: '#9c27b0' },
        extreme: { msg: 'Absolute indoor confinement required.', level: 'Extreme', color: '#7b0000' },
      },
      elderly: {
        low: { msg: 'Normal activities. Good air quality today.', level: 'Low Risk', color: '#00e676' },
        medium: { msg: 'Take breaks during outdoor exercise.', level: 'Caution', color: '#ffab00' },
        high: { msg: 'Avoid outdoor exposure. Monitor heart rate.', level: 'High Risk', color: '#f44336' },
        'very-high': { msg: 'Stay indoors. Have medication ready.', level: 'Danger', color: '#9c27b0' },
        extreme: { msg: 'Medical alert. Contact doctor if breathing difficulty.', level: 'Extreme', color: '#7b0000' },
      },
      asthma: {
        low: { msg: 'Carry inhaler but should be fine outdoors.', level: 'Low Risk', color: '#00e676' },
        medium: { msg: 'Have rescue inhaler accessible. Watch symptoms.', level: 'Caution', color: '#ffab00' },
        high: { msg: 'Avoid all outdoor activity. Increase inhaler use.', level: 'High Risk', color: '#f44336' },
        'very-high': { msg: 'High attack risk. Stay indoors with purifier.', level: 'Danger', color: '#9c27b0' },
        extreme: { msg: 'Emergency risk. Seek medical attention if outdoors.', level: 'Extreme', color: '#7b0000' },
      },
    };

    for (const group of ['children', 'elderly', 'asthma']) {
      const r = risks[group][level.risk] || risks[group].low;
      const msgEl = document.getElementById(`risk-msg-${group}`);
      const levelEl = document.getElementById(`risk-level-${group}`);
      const card = document.getElementById(`risk-${group}`);

      if (msgEl) msgEl.textContent = r.msg;

      if (levelEl) {
        levelEl.textContent = r.level;
        levelEl.style.color = r.color;
      }

      if (card) card.style.borderLeftColor = r.color;
    }
  }

  // ── CHAT ──
  function appendUserMessage(text) {
    const wrap = document.getElementById('chat-messages');
    if (!wrap) return;

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble user-bubble';

    bubble.innerHTML = `
      <div class="bubble-avatar">🙋</div>
      <div class="bubble-content">${escapeHtml(text)}</div>
    `;

    wrap.appendChild(bubble);
    scrollChat();
  }

  function appendAssistantMessage(text) {
    const wrap = document.getElementById('chat-messages');
    if (!wrap) return;

    const typing = wrap.querySelector('.typing-bubble');
    if (typing) typing.remove();

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble assistant-bubble';

    bubble.innerHTML = `
      <div class="bubble-avatar">🌿</div>
      <div class="bubble-content">${formatMarkdown(text)}</div>
    `;

    wrap.appendChild(bubble);
    scrollChat();
  }

  function showTypingIndicator() {
    const wrap = document.getElementById('chat-messages');
    if (!wrap) return;

    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble assistant-bubble typing-bubble';

    bubble.innerHTML = `
      <div class="bubble-avatar">🌿</div>
      <div class="typing-indicator">
        <div class="typing-dot"></div>
        <div class="typing-dot"></div>
        <div class="typing-dot"></div>
      </div>
    `;

    wrap.appendChild(bubble);
    scrollChat();
  }

  function scrollChat() {
    const wrap = document.getElementById('chat-messages');
    if (!wrap) return;

    setTimeout(() => {
      wrap.scrollTop = wrap.scrollHeight;
    }, 50);
  }

  // ── ROUTINE ──
  function renderRoutine(items, period) {
    const container = document.getElementById('routine-content');
    if (!container) return;

    if (!items || items.length === 0) {
      container.innerHTML = '<div class="routine-placeholder"><div class="placeholder-icon">❌</div><p>Could not generate routine. Try again.</p></div>';
      return;
    }

    container.innerHTML = items.map((item, i) => `
      <div class="routine-item" style="animation-delay:${i * 0.07}s">
        <div class="routine-time">${escapeHtml(item.time || '')}</div>
        <div>
          <div class="routine-text">${item.icon || '•'} ${escapeHtml(item.action || item.text || '')}</div>
          <div class="routine-impact">✦ ${escapeHtml(item.impact || item.benefit || '')}</div>
        </div>
      </div>
    `).join('');
  }

  // ── TIPS ──
  function renderTips(tips) {
    const list = document.getElementById('tips-list');
    if (!list || !tips || tips.length === 0) return;

    list.innerHTML = tips.map(tip => `
      <div class="tip-item">
        <div class="tip-icon">${tip.icon || '💡'}</div>
        <div class="tip-body">
          <div class="tip-title">${escapeHtml(tip.title || '')}</div>
          <div class="tip-text">${escapeHtml(tip.text || '')}</div>
        </div>
        <div class="tip-impact ${tip.impact || 'medium'}">${(tip.impact || 'Medium').charAt(0).toUpperCase() + (tip.impact || 'medium').slice(1)}</div>
      </div>
    `).join('');
  }

  // ── ALTERNATIVES ──
  function renderAlternatives(alts) {
    if (!alts || alts.length === 0) return;

    const grid = document.getElementById('alts-grid');
    if (!grid) return;

    grid.innerHTML = alts.map(a => `
      <div class="alt-card ${STATE.adoptedActions.includes(a.action_key) ? 'adopted' : ''}">
        <div class="alt-swap">
          <div class="alt-from">${a.icon_from || ''} ${escapeHtml(a.label_from || '')}</div>
          <div class="alt-arrow">→</div>
          <div class="alt-to">${a.icon_to || ''} ${escapeHtml(a.label_to || '')}</div>
        </div>
        <div class="alt-impact-line">
          <span class="alt-co2">${escapeHtml(a.co2_saving || '')}</span>
          <span class="alt-health">${escapeHtml(a.health_benefit || '')}</span>
        </div>
        <button class="alt-adopt-btn ${STATE.adoptedActions.includes(a.action_key) ? 'adopted' : ''}"
          id="adopt-${escapeHtml(a.action_key)}"
          data-action="${escapeHtml(a.action_key)}">
          ${STATE.adoptedActions.includes(a.action_key) ? '✓ Adopted!' : "I'll do this today"}
        </button>
      </div>
    `).join('');

    grid.querySelectorAll('.alt-adopt-btn').forEach(btn => {
      btn.addEventListener('click', () => handleAdopt(btn));
    });
  }

  // ── UTILITIES ──
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatMarkdown(text) {
    return text
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>')
      .replace(/^#{1,3}\s+(.+)$/gm, '<strong>$1</strong>')
      .replace(/^[-•]\s+(.+)$/gm, '<li>$1</li>')
      .replace(/((<li>.*<\/li>\n?)+)/g, '<ul>$1</ul>')
      .replace(/\n\n/g, '</p><p>')
      .replace(/^(?!<[uolpsh])/m, '<p>')
      .replace(/(?<![>])$/m, '</p>')
      .replace(/<p><\/p>/g, '');
  }

  function animateValue(id, target) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = target;
  }

  function showLoading(text) {
    const overlay = document.getElementById('loading-overlay');
    const textEl = document.getElementById('loading-text');

    if (overlay) overlay.classList.remove('hidden');
    if (textEl) textEl.textContent = text;
  }

  function hideLoading() {
    document.getElementById('loading-overlay')?.classList.add('hidden');
  }

  function showToast(message, type = 'info', duration = 4000) {
    const container = document.getElementById('toast-container');
    if (!container) return;

    const toast = document.createElement('div');
    toast.className = `toast ${type}`;

    const icons = { success: '✅', error: '❌', info: 'ℹ️' };
    toast.innerHTML = `<span>${icons[type] || '•'}</span>${escapeHtml(message)}`;

    container.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateX(100%)';
      toast.style.transition = 'all 0.3s ease';

      setTimeout(() => toast.remove(), 300);
    }, duration);
  }

  return {
    updateGauge,
    updatePollutants,
    updateHealthRisks,
    appendUserMessage,
    appendAssistantMessage,
    showTypingIndicator,
    scrollChat,
    renderRoutine,
    renderTips,
    renderAlternatives,
    showLoading,
    hideLoading,
    showToast,
    escapeHtml,
  };
})();

// ═══════════════════════════════════════════════════════════════
// CORE ORCHESTRATION
// ═══════════════════════════════════════════════════════════════
async function loadAirQuality() {
  if (STATE.lat == null || STATE.lon == null) return;

  try {
    const data = await AirQualityModule.fetch(STATE.lat, STATE.lon);
    STATE.aqiData = data;

    UIModule.updateGauge(data.aqi);
    UIModule.updatePollutants(data);
    UIModule.updateHealthRisks(data.aqi);

    const now = new Date();
    const updatedEl = document.getElementById('last-updated');

    if (updatedEl) {
      updatedEl.textContent =
        `Updated ${now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    }

    if (STATE.apiKey && STATE.chatHistory.length === 0) {
      setTimeout(triggerInitialBriefing, 500);
    }

    UIModule.showToast(`Air quality data loaded for ${STATE.locationName}`, 'success', 3000);

  } catch (err) {
    console.error(err);
    UIModule.showToast('Failed to load air quality data. Please check your connection.', 'error');
  }
}

async function triggerInitialBriefing() {
  UIModule.showTypingIndicator();

  try {
    const briefing = await GeminiModule.generateInitialBriefing();
    UIModule.appendAssistantMessage(briefing);

  } catch (err) {
    console.error('Briefing error:', err);
    // Always remove typing indicator even on failure
    const wrap = document.getElementById('chat-messages');
    wrap?.querySelector('.typing-bubble')?.remove();

    const aqiInfo = STATE.aqiData
      ? `Current AQI: **${STATE.aqiData.aqi}** (${getAQILevel(STATE.aqiData.aqi).label}) in **${STATE.locationName}**.`
      : '';
    UIModule.appendAssistantMessage(
      `⚠️ **AI Error:** ${err.message}\n\n${aqiInfo}\n\nYou can still type a question below — or check your API key in ⚙️ Settings.`
    );
  }
}

async function handleLocation(loc) {
  document.getElementById('location-name').textContent = `📍 ${loc.name}`;
  document.getElementById('city-input').value = '';

  UIModule.showLoading(`Loading air quality for ${loc.name}…`);
  await loadAirQuality();
  UIModule.hideLoading();

  if (STATE.refreshTimer) clearInterval(STATE.refreshTimer);
  STATE.refreshTimer = setInterval(loadAirQuality, CONFIG.REFRESH_INTERVAL);
}

function handleAdopt(btn) {
  const key = btn.dataset.action;

  if (STATE.adoptedActions.includes(key)) {
    ImpactTracker.unadopt(key);
    btn.textContent = "I'll do this today";
    btn.classList.remove('adopted');
    btn.closest('.alt-card')?.classList.remove('adopted');

  } else {
    ImpactTracker.adopt(key);
    btn.textContent = '✓ Adopted!';
    btn.classList.add('adopted');
    btn.closest('.alt-card')?.classList.add('adopted');

    UIModule.showToast('Great choice! Impact tracked 💚', 'success', 2500);
  }
}

// ═══════════════════════════════════════════════════════════════
// SETTINGS & API KEY
// ═══════════════════════════════════════════════════════════════
function updateApiKeyStatus() {
  const banner = document.getElementById('api-key-banner');
  const sendBtn = document.getElementById('send-btn');
  const aiDot = document.getElementById('ai-status-dot');
  const aiLabel = document.getElementById('ai-status-label');

  if (STATE.apiKey) {
    banner?.classList.add('hidden');
    if (sendBtn) sendBtn.disabled = false;
    if (aiDot) aiDot.classList.add('online');
    if (aiLabel) aiLabel.textContent = 'Online';

  } else {
    banner?.classList.remove('hidden');
    if (sendBtn) sendBtn.disabled = true;
    if (aiDot) aiDot.classList.remove('online');
    if (aiLabel) aiLabel.textContent = 'Offline';
  }
}

function loadProfile() {
  const p = STATE.profile;

  ['children', 'elderly', 'asthma', 'heart'].forEach(k => {
    const el = document.getElementById(`has-${k}`);

    if (el) {
      el.checked = !!p[`has${k.charAt(0).toUpperCase() + k.slice(1)}`];
    }
  });

  const homeType = document.getElementById('home-type');
  if (homeType && p.homeType) homeType.value = p.homeType;

  const commuteType = document.getElementById('commute-type');
  if (commuteType && p.commuteType) commuteType.value = p.commuteType;
}

// ═══════════════════════════════════════════════════════════════
// EVENT LISTENERS
// ═══════════════════════════════════════════════════════════════
function attachEventListeners() {

  // ── LOCATION ──
  document.getElementById('detect-location-btn').addEventListener('click', async () => {
    UIModule.showLoading('Detecting your location…');

    try {
      const loc = await LocationModule.detectByBrowser();
      await handleLocation(loc);

    } catch (err) {
      UIModule.hideLoading();
      UIModule.showToast('Could not detect location. Please type your city.', 'error');
    }
  });

  document.getElementById('search-location-btn').addEventListener('click', async () => {
    const city = document.getElementById('city-input').value.trim();

    if (!city) {
      return UIModule.showToast('Please enter a city name.', 'error');
    }

    UIModule.showLoading(`Searching for ${city}…`);

    try {
      const loc = await LocationModule.searchCity(city);
      await handleLocation(loc);

    } catch (err) {
      UIModule.hideLoading();
      UIModule.showToast('City not found. Try a different name.', 'error');
    }
  });

  document.getElementById('city-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      document.getElementById('search-location-btn').click();
    }
  });

  // ── REFRESH ──
  document.getElementById('refresh-btn').addEventListener('click', async () => {
    if (STATE.lat == null || STATE.lon == null) {
      return UIModule.showToast('Please set your location first.', 'info');
    }

    UIModule.showToast('Refreshing air quality data…', 'info', 2000);
    await loadAirQuality();
  });

  // ── SETTINGS MODAL ──
  document.getElementById('settings-btn').addEventListener('click', () => {
    document.getElementById('settings-modal').classList.add('open');

    loadProfile();

    const keyInput = document.getElementById('api-key-input');

    if (STATE.apiKey && keyInput) {
      keyInput.value = STATE.apiKey;
    }
  });

  document.getElementById('settings-close').addEventListener('click', () => {
    document.getElementById('settings-modal').classList.remove('open');
  });

  document.getElementById('settings-modal').addEventListener('click', e => {
    if (e.target === document.getElementById('settings-modal')) {
      document.getElementById('settings-modal').classList.remove('open');
    }
  });

  // ── API KEY ──
  document.getElementById('api-key-banner-btn').addEventListener('click', () => {
    document.getElementById('settings-btn').click();
  });

  document.getElementById('save-api-key-btn').addEventListener('click', async () => {
    const key = document.getElementById('api-key-input').value.trim();
    const statusEl = document.getElementById('api-key-status');
    const saveBtn = document.getElementById('save-api-key-btn');

    if (!key) {
      statusEl.textContent = 'Please enter an API key.';
      statusEl.className = 'api-key-status error';
      return;
    }

    saveBtn.disabled = true;
    statusEl.textContent = 'Validating key…';
    statusEl.className = 'api-key-status';

    try {
      const testRes = await window.fetch(`${CONFIG.GEMINI_API_BASE}?key=${key}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [{ text: 'Reply with one word: OK' }]
            }
          ],
          generationConfig: {
            maxOutputTokens: 5
          }
        })
      });

      // Read the complete response from Google
      const responseText = await testRes.text();

      let result = {};

      try {
        result = JSON.parse(responseText);
      } catch {
        // Preserve raw response for debugging
      }

      if (!testRes.ok) {
        const errorMessage =
          result.error?.message ||
          responseText ||
          `HTTP ${testRes.status}`;

        throw new Error(`HTTP ${testRes.status}: ${errorMessage}`);
      }

      // Save the key only after successful validation
      STATE.apiKey = key;
      localStorage.setItem('clearair_gemini_key', key);

      statusEl.textContent = '✅ Key validated and saved!';
      statusEl.className = 'api-key-status success';

      updateApiKeyStatus();
      UIModule.showToast('Gemini AI connected! 🤖', 'success');

      if (STATE.aqiData && STATE.chatHistory.length === 0) {
        setTimeout(triggerInitialBriefing, 1000);
      }

    } catch (err) {
      console.error('Gemini API validation error:', err);

      // Keep the previously saved key if the new one fails
      STATE.apiKey = localStorage.getItem('clearair_gemini_key') || '';

      statusEl.textContent = '❌ ' + err.message;
      statusEl.className = 'api-key-status error';

      updateApiKeyStatus();

    } finally {
      saveBtn.disabled = false;
    }
  });

  // ── SAVE PROFILE ──
  document.getElementById('save-profile-btn').addEventListener('click', () => {
    STATE.profile = {
      hasChildren: document.getElementById('has-children').checked,
      hasElderly: document.getElementById('has-elderly').checked,
      hasAsthma: document.getElementById('has-asthma').checked,
      hasHeart: document.getElementById('has-heart').checked,
      homeType: document.getElementById('home-type').value,
      commuteType: document.getElementById('commute-type').value,
    };

    localStorage.setItem('clearair_profile', JSON.stringify(STATE.profile));

    document.getElementById('settings-modal').classList.remove('open');
    UIModule.showToast('Family profile saved! Advice will be personalized. 👨‍👩‍👧‍👦', 'success');
  });

  // ── CHAT ──
  const chatInput = document.getElementById('chat-input');
  const sendBtn = document.getElementById('send-btn');

  async function sendMessage() {
    const text = chatInput.value.trim();

    if (!text || !STATE.apiKey) return;

    chatInput.value = '';
    sendBtn.disabled = true;

    UIModule.appendUserMessage(text);
    UIModule.showTypingIndicator();

    try {
      const reply = await GeminiModule.chat(text);
      UIModule.appendAssistantMessage(reply);

    } catch (err) {
      UIModule.appendAssistantMessage(
        `⚠️ Error: ${err.message}. Please check your API key in settings.`
      );

    } finally {
      sendBtn.disabled = !STATE.apiKey;
      chatInput.focus();
    }
  }

  sendBtn.addEventListener('click', sendMessage);

  chatInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  // ── QUICK PROMPTS ──
  document.querySelectorAll('.quick-prompt-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!STATE.apiKey) {
        UIModule.showToast('Add your Gemini API key in settings first!', 'info');
        return;
      }

      document.getElementById('chat-input').value = btn.dataset.prompt;
      sendMessage();
    });
  });

  // ── ROUTINE TABS ──
  document.querySelectorAll('.routine-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.routine-tab').forEach(t => t.classList.remove('active'));

      tab.classList.add('active');
      STATE.activeTab = tab.dataset.tab;

      const data = STATE.routineData[STATE.activeTab];

      if (data && data.length > 0) {
        UIModule.renderRoutine(data, STATE.activeTab);
      }
    });
  });

  // ── GENERATE ROUTINE ──
  document.getElementById('gen-routine-btn').addEventListener('click', async () => {
    if (!STATE.apiKey) {
      return UIModule.showToast('Add Gemini API key to generate routines!', 'info');
    }

    if (!STATE.aqiData) {
      return UIModule.showToast('Load air quality data first.', 'info');
    }

    const btn = document.getElementById('gen-routine-btn');

    btn.disabled = true;
    btn.textContent = '⏳ Generating…';

    document.getElementById('routine-content').innerHTML = `
      <div class="routine-placeholder">
        <div class="placeholder-icon">⏳</div>
        <p>AI is crafting your personalized routine…</p>
      </div>`;

    try {
      const items = await GeminiModule.generateRoutine(STATE.activeTab);

      STATE.routineData[STATE.activeTab] = items;
      UIModule.renderRoutine(items, STATE.activeTab);

      UIModule.showToast('Routine generated! ✨', 'success', 2500);

    } catch (err) {
      UIModule.showToast('Failed to generate routine: ' + err.message, 'error');

    } finally {
      btn.disabled = false;
      btn.textContent = 'Generate';
    }
  });

  // ── GENERATE TIPS ──
  document.getElementById('gen-tips-btn').addEventListener('click', async () => {
    if (!STATE.apiKey) {
      return UIModule.showToast('Add Gemini API key to refresh tips!', 'info');
    }

    if (!STATE.aqiData) {
      return UIModule.showToast('Load air quality data first.', 'info');
    }

    const btn = document.getElementById('gen-tips-btn');

    btn.disabled = true;
    btn.textContent = '⏳';

    try {
      const tips = await GeminiModule.generateTips();

      UIModule.renderTips(tips);
      UIModule.showToast('Tips refreshed! 🏠', 'success', 2000);

    } catch (err) {
      UIModule.showToast('Failed to load tips: ' + err.message, 'error');

    } finally {
      btn.disabled = false;
      btn.textContent = 'Refresh';
    }
  });

  // ── GENERATE ALTERNATIVES ──
  document.getElementById('gen-alts-btn').addEventListener('click', async () => {
    if (!STATE.apiKey) {
      return UIModule.showToast('Add Gemini API key to get AI suggestions!', 'info');
    }

    if (!STATE.aqiData) {
      return UIModule.showToast('Load air quality data first.', 'info');
    }

    const btn = document.getElementById('gen-alts-btn');

    btn.disabled = true;
    btn.textContent = '⏳ Getting…';

    try {
      const alts = await GeminiModule.generateAlternatives();

      UIModule.renderAlternatives(alts);
      UIModule.showToast('AI-powered alternatives loaded! 🌱', 'success', 2500);

    } catch (err) {
      UIModule.showToast('Failed to load alternatives: ' + err.message, 'error');

    } finally {
      btn.disabled = false;
      btn.textContent = 'Get Suggestions';
    }
  });

  // ── STATIC ADOPT BUTTONS ──
  document.querySelectorAll('.alt-adopt-btn[id^="adopt-"]').forEach(btn => {
    btn.addEventListener('click', () => handleAdopt(btn));
  });

  // ── NAVBAR SCROLL ──
  window.addEventListener('scroll', () => {
    document.getElementById('navbar')?.classList.toggle('scrolled', window.scrollY > 50);
  });
}

// ═══════════════════════════════════════════════════════════════
// APP INIT
// ═══════════════════════════════════════════════════════════════
async function init() {
  ParticleEngine.init();

  // Persist the built-in key to localStorage if none is already saved
  if (!localStorage.getItem('clearair_gemini_key') && STATE.apiKey) {
    localStorage.setItem('clearair_gemini_key', STATE.apiKey);
  }

  updateApiKeyStatus();
  loadProfile();
  ImpactTracker.init();
  attachEventListeners();

  UIModule.showLoading('Detecting your location…');

  try {
    const loc = await LocationModule.detectByBrowser();
    await handleLocation(loc);

  } catch (err) {
    UIModule.hideLoading();

    document.getElementById('location-name').textContent =
      '📍 Enter your city above to get started';

    document.getElementById('nav-aqi-label').textContent =
      'Set your location →';
  }
}

// Boot
document.addEventListener('DOMContentLoaded', init);
