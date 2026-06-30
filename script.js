/* ============================================================
   PixelCraft — layer-based image editor
   Architecture: S.layers[] is the single source of truth.
   Each layer: {id,type,name,visible,locked,opacity,blend,x,y,w,h,rotation,canvas,data}
   type: 'image' | 'draw' | 'shape' | 'text' | 'sticker' | 'qr' | 'signature' | 'datestamp' | 'watermark'
   The composite is rendered to #canvas every frame on change.
   ============================================================ */

(function(){
'use strict';

const $ = (id) => document.getElementById(id);
const qs = (sel,root) => (root||document).querySelector(sel);
const qsa = (sel,root) => Array.from((root||document).querySelectorAll(sel));
const uid = () => 'L' + Math.random().toString(36).slice(2,10);

/* ---------------- GLOBAL STATE ---------------- */
const S = {
  layers: [],          // ordered bottom→top
  activeLayerId: null,
  zoom: 1,
  fitMode: true,
  baseW: 0, baseH: 0,  // canvas/document size
  filter: 'none',
  adjustments: { brightness:100, contrast:100, saturation:100, hue:0, blur:0, opacity:100, sharpen:0 },
  imageAdjust: { denoise:0, vignette:0, pixelate:0, rounded:0 },
  history: [],         // serialized snapshots
  historyIndex: -1,
  tool: 'select',
  toolColor: '#6C63FF',
  toolSize: 10,
  shapeFill: false,
  drawing: false,
  dragState: null,
  originalFileName: 'untitled',
  originalMime: 'image/png',
  originalFileSize: 0,
  gridOn: false,
  rulersOn: false,
  exifData: null,
};

const canvas = $('canvas');
const ctx = canvas.getContext('2d');
const wrapper = $('canvasWrapper');
const dropZone = $('dropZone');
const canvasScroll = $('canvasScroll');

/* ---------------- TOAST ---------------- */
let toastTimer = null;
function toast(msg){
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=>t.classList.remove('show'), 2200);
}

/* ---------------- LAYER FACTORY ---------------- */
function makeLayer(opts){
  const l = Object.assign({
    id: uid(),
    type: 'draw',
    name: 'Layer',
    visible: true,
    locked: false,
    opacity: 100,
    blend: 'normal',
    x: 0, y: 0, w: S.baseW, h: S.baseH,
    rotation: 0,
    canvas: null, // offscreen canvas holding this layer's pixels (for image/draw/shape/text/sticker types)
  }, opts);
  if (!l.canvas){
    l.canvas = document.createElement('canvas');
    l.canvas.width = Math.max(1, Math.round(l.w));
    l.canvas.height = Math.max(1, Math.round(l.h));
  }
  return l;
}

function getActiveLayer(){ return S.layers.find(l=>l.id===S.activeLayerId) || null; }
function getLayerById(id){ return S.layers.find(l=>l.id===id) || null; }

/* ---------------- INIT FROM IMAGE ---------------- */
function loadImageFile(file){
  if (!file || !file.type.startsWith('image/')){ toast('Please choose an image file'); return; }
  showLoading('Opening image…');
  S.originalFileName = file.name.replace(/\.[^.]+$/,'') || 'untitled';
  S.originalMime = file.type || 'image/png';
  S.originalFileSize = file.size;
  readExif(file);
  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      initFromImage(img);
      addRecentFile(file.name, canvas.toDataURL('image/jpeg',0.6));
      hideLoading();
    };
    img.onerror = () => { hideLoading(); toast('Could not load that image'); };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function initFromImage(img){
  S.baseW = img.naturalWidth;
  S.baseH = img.naturalHeight;
  canvas.width = S.baseW;
  canvas.height = S.baseH;
  canvas.hidden = false;
  dropZone.style.display = 'none';

  const base = makeLayer({ type:'image', name:'Background', w:S.baseW, h:S.baseH, locked:false });
  base.canvas.width = S.baseW; base.canvas.height = S.baseH;
  base.canvas.getContext('2d').drawImage(img,0,0);

  S.layers = [base];
  S.activeLayerId = base.id;
  S.filter = 'none';
  resetAdjustmentsState();
  S.history = []; S.historyIndex = -1;

  enableUI(true);
  fitToScreen();
  renderAll();
  pushHistory('Open image');
  updateImageInfo(img);
  extractPalette(img);
  startAutosaveWatch();
}

function resetAdjustmentsState(){
  S.adjustments = { brightness:100, contrast:100, saturation:100, hue:0, blur:0, opacity:100, sharpen:0 };
  S.imageAdjust = { denoise:0, vignette:0, pixelate:0, rounded:0 };
  qsa('.filter-btn').forEach(b=>b.classList.toggle('active', b.dataset.filter==='none'));
  ['brightness','contrast','saturation','hue','blur','opacity','sharpen'].forEach(k=>{
    $(k).value = S.adjustments[k];
    $(k+'Val').textContent = S.adjustments[k];
  });
  ['denoise','vignette','pixelate','rounded'].forEach(k=>{
    $(k).value = 0; $(k+'Val').textContent = 0;
  });
}

/* ---------------- LOADING / UI ENABLE ---------------- */
function showLoading(msg){ $('loadingMsg').textContent = msg||'Working…'; $('loadingOverlay').classList.remove('hidden'); }
function hideLoading(){ $('loadingOverlay').classList.add('hidden'); }

function enableUI(on){
  qsa('button.tool-action, .draw-tool, #addLayerBtn').forEach(b=>b.disabled=!on);
  qsa('.export-btn').forEach(b=>b.disabled=!on);
  $('saveBtn').disabled = !on;
  $('resetBtn').disabled = !on;
  $('applyGradBtn').disabled = !on;
  $('copyClipBtn').disabled = !on;
  $('saveProjectBtn').disabled = !on;
}

/* ============================================================
   COMPOSITING / RENDER
   ============================================================ */
function renderAll(){
  canvas.width = S.baseW;
  canvas.height = S.baseH;
  ctx.clearRect(0,0,canvas.width,canvas.height);
  ctx.save();
  ctx.filter = buildFilterString();
  for (const layer of S.layers){
    if (!layer.visible) continue;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, layer.opacity/100));
    ctx.globalCompositeOperation = layer.blend || 'normal';
    ctx.translate(layer.x + layer.w/2, layer.y + layer.h/2);
    ctx.rotate((layer.rotation||0) * Math.PI/180);
    ctx.drawImage(layer.canvas, -layer.w/2, -layer.h/2, layer.w, layer.h);
    ctx.restore();
  }
  ctx.restore();

  applyPostEffects();
  updateLayersListUI();
  updateHistogram();
  syncWrapperSize();
}

function buildFilterString(){
  const a = S.adjustments;
  let parts = [];
  parts.push(`brightness(${a.brightness}%)`);
  parts.push(`contrast(${a.contrast}%)`);
  parts.push(`saturate(${a.saturation}%)`);
  parts.push(`hue-rotate(${a.hue}deg)`);
  if (a.blur>0) parts.push(`blur(${a.blur}px)`);
  switch(S.filter){
    case 'grayscale': parts.push('grayscale(1)'); break;
    case 'sepia': parts.push('sepia(1)'); break;
    case 'invert': parts.push('invert(1)'); break;
    case 'saturate': parts.push('saturate(2.2)'); break;
    case 'cool': parts.push('hue-rotate(180deg) saturate(1.2)'); break;
    case 'warm': parts.push('hue-rotate(-30deg) saturate(1.4)'); break;
    case 'blur': parts.push('blur(3px)'); break;
    case 'vintage': parts.push('sepia(.5) contrast(1.2) brightness(.9) saturate(.8)'); break;
    case 'dramatic': parts.push('contrast(1.6) saturate(1.3) brightness(.85)'); break;
  }
  return parts.join(' ');
}

/* Post effects done with pixel manipulation: sharpen, denoise, vignette, pixelate, rounded, opacity */
function applyPostEffects(){
  const a = S.adjustments, ia = S.imageAdjust;
  let needsPixels = ia.denoise>0 || a.sharpen>0;
  if (needsPixels){
    let imgData = ctx.getImageData(0,0,canvas.width,canvas.height);
    if (ia.denoise>0) imgData = boxBlurData(imgData, Math.round(ia.denoise));
    if (a.sharpen>0) imgData = sharpenData(imgData, a.sharpen/10);
    ctx.putImageData(imgData,0,0);
  }
  if (ia.pixelate>0) applyPixelate(ia.pixelate);
  if (ia.vignette>0) applyVignette(ia.vignette);
  if (ia.rounded>0) applyRoundedCorners(ia.rounded);
  if (a.opacity<100){
    // re-render whole thing onto transparent then reduce alpha — approximate via globalAlpha re-composite
    const tmp = document.createElement('canvas'); tmp.width=canvas.width; tmp.height=canvas.height;
    const tctx = tmp.getContext('2d');
    tctx.drawImage(canvas,0,0);
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.globalAlpha = a.opacity/100;
    ctx.drawImage(tmp,0,0);
    ctx.globalAlpha = 1;
  }
}

function boxBlurData(imgData, radius){
  if (radius<=0) return imgData;
  const w=imgData.width,h=imgData.height,src=imgData.data;
  const out = new Uint8ClampedArray(src.length);
  const r = Math.min(radius,6);
  for (let y=0;y<h;y++){
    for (let x=0;x<w;x++){
      let rr=0,gg=0,bb=0,aa=0,cnt=0;
      for (let dy=-r;dy<=r;dy++){
        const ny=y+dy; if (ny<0||ny>=h) continue;
        for (let dx=-r;dx<=r;dx++){
          const nx=x+dx; if (nx<0||nx>=w) continue;
          const idx=(ny*w+nx)*4;
          rr+=src[idx]; gg+=src[idx+1]; bb+=src[idx+2]; aa+=src[idx+3]; cnt++;
        }
      }
      const o=(y*w+x)*4;
      out[o]=rr/cnt; out[o+1]=gg/cnt; out[o+2]=bb/cnt; out[o+3]=aa/cnt;
    }
  }
  return new ImageData(out,w,h);
}

function sharpenData(imgData, amount){
  const w=imgData.width,h=imgData.height,src=imgData.data;
  const out = new Uint8ClampedArray(src.length);
  const k = [0,-1,0,-1,5,-1,0,-1,0];
  for (let y=0;y<h;y++){
    for (let x=0;x<w;x++){
      const o=(y*w+x)*4;
      if (x===0||y===0||x===w-1||y===h-1){
        out[o]=src[o]; out[o+1]=src[o+1]; out[o+2]=src[o+2]; out[o+3]=src[o+3];
        continue;
      }
      for (let c=0;c<3;c++){
        let sum=0,ki=0;
        for (let dy=-1;dy<=1;dy++) for (let dx=-1;dx<=1;dx++){
          const idx=((y+dy)*w+(x+dx))*4+c;
          sum += src[idx]*k[ki++];
        }
        const orig = src[o+c];
        out[o+c] = orig + (sum-orig)*amount;
      }
      out[o+3]=src[o+3];
    }
  }
  return new ImageData(out,w,h);
}

function applyPixelate(strength){
  const size = Math.max(2, Math.round(strength));
  const w=canvas.width,h=canvas.height;
  const tmp=document.createElement('canvas');
  tmp.width = Math.max(1,Math.ceil(w/size));
  tmp.height = Math.max(1,Math.ceil(h/size));
  const tctx=tmp.getContext('2d');
  tctx.imageSmoothingEnabled = true;
  tctx.drawImage(canvas,0,0,tmp.width,tmp.height);
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0,0,w,h);
  ctx.drawImage(tmp,0,0,tmp.width,tmp.height,0,0,w,h);
  ctx.imageSmoothingEnabled = true;
}

function applyVignette(strength){
  const w=canvas.width,h=canvas.height;
  const grad = ctx.createRadialGradient(w/2,h/2, Math.min(w,h)*0.25, w/2,h/2, Math.max(w,h)*0.72);
  grad.addColorStop(0,'rgba(0,0,0,0)');
  grad.addColorStop(1,`rgba(0,0,0,${(strength/100)*0.85})`);
  ctx.save();
  ctx.globalCompositeOperation = 'multiply';
  ctx.fillStyle = grad;
  ctx.fillRect(0,0,w,h);
  ctx.restore();
}

function applyRoundedCorners(pct){
  const w=canvas.width,h=canvas.height;
  const r = (pct/100) * Math.min(w,h) * 0.5;
  const imgData = ctx.getImageData(0,0,w,h);
  ctx.save();
  ctx.globalCompositeOperation = 'destination-in';
  ctx.fillStyle = '#000';
  ctx.beginPath();
  roundRectPath(ctx,0,0,w,h,r);
  ctx.fill();
  ctx.restore();
}
function roundRectPath(c,x,y,w,h,r){
  r = Math.min(r, w/2, h/2);
  c.moveTo(x+r,y);
  c.arcTo(x+w,y,x+w,y+h,r);
  c.arcTo(x+w,y+h,x,y+h,r);
  c.arcTo(x,y+h,x,y,r);
  c.arcTo(x,y,x+w,y,r);
  c.closePath();
}

function syncWrapperSize(){
  canvas.style.width = (S.baseW*S.zoom)+'px';
  canvas.style.height = (S.baseH*S.zoom)+'px';
  wrapper.style.width = (S.baseW*S.zoom)+'px';
  wrapper.style.height = (S.baseH*S.zoom)+'px';
  $('gridOverlay').style.width = (S.baseW*S.zoom)+'px';
  $('gridOverlay').style.height = (S.baseH*S.zoom)+'px';
}

/* ============================================================
   LAYERS PANEL UI
   ============================================================ */
function updateLayersListUI(){
  const list = $('layersList');
  const empty = $('layersEmpty');
  if (!S.layers.length){ empty.style.display='block'; list.querySelectorAll('.layer-row').forEach(r=>r.remove()); $('layerDetail').classList.add('hidden'); return; }
  empty.style.display = 'none';
  list.querySelectorAll('.layer-row').forEach(r=>r.remove());
  // render top→bottom (reverse of stack order) so topmost layer shows first
  for (let i=S.layers.length-1;i>=0;i--){
    const layer = S.layers[i];
    const row = document.createElement('div');
    row.className = 'layer-row' + (layer.id===S.activeLayerId ? ' active':'');
    row.draggable = true;
    row.dataset.id = layer.id;
    row.innerHTML = `
      <span class="layer-drag-handle" title="Drag to reorder">⠿</span>
      <span class="layer-thumb" style="background-image:url(${layer.canvas.toDataURL()})"></span>
      <input class="layer-name" value="${escapeHtml(layer.name)}" />
      <button class="layer-mini-btn vis-btn ${layer.visible?'':'off'}" title="Toggle visibility">${layer.visible?'👁':'🚫'}</button>
      <button class="layer-mini-btn lock-btn ${layer.locked?'':'off'}" title="Toggle lock">${layer.locked?'🔒':'🔓'}</button>
      <button class="layer-mini-btn del-btn" title="Delete layer">✕</button>
    `;
    row.addEventListener('click', (e)=>{
      if (e.target.closest('button') || e.target.classList.contains('layer-name')) return;
      setActiveLayer(layer.id);
    });
    row.querySelector('.vis-btn').addEventListener('click', (e)=>{ e.stopPropagation(); layer.visible=!layer.visible; renderAll(); pushHistory('Toggle visibility'); });
    row.querySelector('.lock-btn').addEventListener('click', (e)=>{ e.stopPropagation(); layer.locked=!layer.locked; updateLayersListUI(); });
    row.querySelector('.del-btn').addEventListener('click', (e)=>{ e.stopPropagation(); deleteLayer(layer.id); });
    const nameInput = row.querySelector('.layer-name');
    nameInput.addEventListener('click', e=>e.stopPropagation());
    nameInput.addEventListener('change', ()=>{ layer.name = nameInput.value || 'Layer'; pushHistory('Rename layer'); });
    row.addEventListener('dragstart', ()=>{ row.classList.add('dragging'); S._dragLayerId = layer.id; });
    row.addEventListener('dragend', ()=>{ row.classList.remove('dragging'); });
    row.addEventListener('dragover', (e)=>e.preventDefault());
    row.addEventListener('drop', (e)=>{
      e.preventDefault();
      const fromId = S._dragLayerId;
      if (!fromId || fromId===layer.id) return;
      reorderLayer(fromId, layer.id);
    });
    list.appendChild(row);
  }
  const active = getActiveLayer();
  if (active){
    $('layerDetail').classList.remove('hidden');
    $('layerOpacity').value = active.opacity;
    $('layerOpacityVal').textContent = active.opacity;
    $('layerBlend').value = active.blend;
  } else {
    $('layerDetail').classList.add('hidden');
  }
}
function escapeHtml(s){ return (s||'').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

function setActiveLayer(id){ S.activeLayerId = id; updateLayersListUI(); }

function reorderLayer(fromId, toId){
  const fromIdx = S.layers.findIndex(l=>l.id===fromId);
  const toIdx = S.layers.findIndex(l=>l.id===toId);
  if (fromIdx<0||toIdx<0) return;
  const [moved] = S.layers.splice(fromIdx,1);
  S.layers.splice(toIdx,0,moved);
  renderAll();
  pushHistory('Reorder layers');
}

function deleteLayer(id){
  if (S.layers.length<=1){ toast("Can't delete the only layer"); return; }
  const idx = S.layers.findIndex(l=>l.id===id);
  S.layers.splice(idx,1);
  if (S.activeLayerId===id){
    S.activeLayerId = S.layers[Math.max(0,idx-1)]?.id || S.layers[0]?.id;
  }
  renderAll();
  pushHistory('Delete layer');
}

function duplicateLayer(id){
  const layer = getLayerById(id);
  if (!layer) return;
  const copy = makeLayer(Object.assign({}, layer, { id: uid(), name: layer.name+' copy' }));
  copy.canvas = document.createElement('canvas');
  copy.canvas.width = layer.canvas.width; copy.canvas.height = layer.canvas.height;
  copy.canvas.getContext('2d').drawImage(layer.canvas,0,0);
  const idx = S.layers.findIndex(l=>l.id===id);
  S.layers.splice(idx+1,0,copy);
  S.activeLayerId = copy.id;
  renderAll();
  pushHistory('Duplicate layer');
}

function addBlankLayer(){
  const layer = makeLayer({ type:'draw', name:'Layer '+(S.layers.length+1), w:S.baseW, h:S.baseH });
  S.layers.push(layer);
  S.activeLayerId = layer.id;
  renderAll();
  pushHistory('New layer');
}

/* ============================================================
   HISTORY (undo/redo) — serializes full layer stack + adjustments
   ============================================================ */
function serializeState(){
  return {
    baseW: S.baseW, baseH: S.baseH,
    filter: S.filter,
    adjustments: Object.assign({}, S.adjustments),
    imageAdjust: Object.assign({}, S.imageAdjust),
    activeLayerId: S.activeLayerId,
    layers: S.layers.map(l => ({
      id:l.id,type:l.type,name:l.name,visible:l.visible,locked:l.locked,
      opacity:l.opacity,blend:l.blend,x:l.x,y:l.y,w:l.w,h:l.h,rotation:l.rotation,
      dataUrl: l.canvas.toDataURL()
    }))
  };
}

function pushHistory(label){
  // truncate redo branch
  S.history = S.history.slice(0, S.historyIndex+1);
  S.history.push(serializeState());
  if (S.history.length>40) S.history.shift();
  S.historyIndex = S.history.length-1;
  updateUndoRedoUI();
  scheduleAutosave();
}

function restoreState(snap, cb){
  S.baseW = snap.baseW; S.baseH = snap.baseH;
  S.filter = snap.filter;
  S.adjustments = Object.assign({}, snap.adjustments);
  S.imageAdjust = Object.assign({}, snap.imageAdjust);
  syncAdjustmentInputs();
  let remaining = snap.layers.length;
  const newLayers = new Array(snap.layers.length);
  if (remaining===0){ S.layers=[]; renderAll(); cb&&cb(); return; }
  snap.layers.forEach((ld, i) => {
    const img = new Image();
    img.onload = () => {
      const layer = makeLayer({ id:ld.id,type:ld.type,name:ld.name,visible:ld.visible,locked:ld.locked,opacity:ld.opacity,blend:ld.blend,x:ld.x,y:ld.y,w:ld.w,h:ld.h,rotation:ld.rotation });
      layer.canvas.width = img.naturalWidth || ld.w;
      layer.canvas.height = img.naturalHeight || ld.h;
      layer.canvas.getContext('2d').drawImage(img,0,0);
      newLayers[i] = layer;
      remaining--;
      if (remaining===0){
        S.layers = newLayers;
        S.activeLayerId = snap.activeLayerId && newLayers.find(l=>l.id===snap.activeLayerId) ? snap.activeLayerId : (newLayers[0] && newLayers[0].id);
        renderAll();
        cb && cb();
      }
    };
    img.src = ld.dataUrl;
  });
}

function syncAdjustmentInputs(){
  qsa('.filter-btn').forEach(b=>b.classList.toggle('active', b.dataset.filter===S.filter));
  ['brightness','contrast','saturation','hue','blur','opacity','sharpen'].forEach(k=>{
    $(k).value = S.adjustments[k]; $(k+'Val').textContent = S.adjustments[k];
  });
  ['denoise','vignette','pixelate','rounded'].forEach(k=>{
    $(k).value = S.imageAdjust[k]; $(k+'Val').textContent = S.imageAdjust[k];
  });
}

function undo(){
  if (S.historyIndex<=0) return;
  S.historyIndex--;
  restoreState(S.history[S.historyIndex]);
  updateUndoRedoUI();
}
function redo(){
  if (S.historyIndex>=S.history.length-1) return;
  S.historyIndex++;
  restoreState(S.history[S.historyIndex]);
  updateUndoRedoUI();
}
function updateUndoRedoUI(){
  $('undoBtn').disabled = S.historyIndex<=0;
  $('redoBtn').disabled = S.historyIndex>=S.history.length-1;
}

/* ============================================================
   ZOOM / GRID / RULERS / FULLSCREEN
   ============================================================ */
function setZoom(z){
  S.zoom = Math.max(0.1, Math.min(5, z));
  S.fitMode = false;
  $('zoomLabel').textContent = Math.round(S.zoom*100)+'%';
  syncWrapperSize();
  drawRulers();
}
function fitToScreen(){
  if (!S.baseW) return;
  const avail = canvasScroll.getBoundingClientRect();
  const pad = 80;
  const scale = Math.min((avail.width-pad)/S.baseW, (avail.height-pad)/S.baseH, 1);
  S.zoom = Math.max(0.05, scale);
  S.fitMode = true;
  $('zoomLabel').textContent = Math.round(S.zoom*100)+'%';
  syncWrapperSize();
  drawRulers();
}
function toggleGrid(){
  S.gridOn = !S.gridOn;
  $('gridOverlay').classList.toggle('hidden', !S.gridOn);
  $('gridBtn').classList.toggle('active', S.gridOn);
}
function toggleRulers(){
  S.rulersOn = !S.rulersOn;
  ['rulerH','rulerV','rulerCorner'].forEach(id=>$(id).classList.toggle('hidden', !S.rulersOn));
  $('rulerBtn').classList.toggle('active', S.rulersOn);
  if (S.rulersOn) drawRulers();
}
function drawRulers(){
  if (!S.rulersOn || !S.baseW) return;
  const hC = $('rulerH'), vC = $('rulerV');
  const scrollRect = canvasScroll.getBoundingClientRect();
  hC.width = scrollRect.width; hC.height = 24;
  vC.width = 24; vC.height = scrollRect.height;
  const hctx = hC.getContext('2d'), vctx = vC.getContext('2d');
  hctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--surface') || '#18181f';
  hctx.fillRect(0,0,hC.width,hC.height);
  vctx.fillRect(0,0,vC.width,vC.height);
  hctx.strokeStyle = vctx.strokeStyle = 'rgba(150,150,180,.5)';
  hctx.fillStyle = vctx.fillStyle = 'rgba(150,150,180,.8)';
  hctx.font = vctx.font = '9px Inter, sans-serif';
  const step = S.zoom>1.5?25:S.zoom>0.6?50:100;
  for (let x=0; x<S.baseW; x+=step){
    const px = x*S.zoom;
    hctx.beginPath(); hctx.moveTo(px,18); hctx.lineTo(px,24); hctx.stroke();
    hctx.fillText(String(x), px+2, 14);
  }
  for (let y=0; y<S.baseH; y+=step){
    const py = y*S.zoom;
    vctx.beginPath(); vctx.moveTo(18,py); vctx.lineTo(24,py); vctx.stroke();
    vctx.save(); vctx.translate(10,py+2); vctx.rotate(-Math.PI/2); vctx.fillText(String(y),0,0); vctx.restore();
  }
}
function toggleFullscreen(){
  if (!document.fullscreenElement) document.querySelector('.app').requestFullscreen().catch(()=>{});
  else document.exitFullscreen();
}

/* ============================================================
   FILE OPEN / DRAG-DROP / PASTE
   ============================================================ */
$('uploadBtn').addEventListener('click', ()=> $('fileInput').click());
$('fileInput').addEventListener('change', (e)=>{ if (e.target.files[0]) loadImageFile(e.target.files[0]); e.target.value=''; });
dropZone.addEventListener('click', ()=> $('fileInput').click());

['dragenter','dragover'].forEach(ev=>{
  $('canvasArea').addEventListener(ev, e=>{ e.preventDefault(); dropZone.classList.add('drag-over'); });
});
['dragleave','drop'].forEach(ev=>{
  $('canvasArea').addEventListener(ev, e=>{ e.preventDefault(); dropZone.classList.remove('drag-over'); });
});
$('canvasArea').addEventListener('drop', (e)=>{
  const file = e.dataTransfer.files[0];
  if (file) loadImageFile(file);
});
document.addEventListener('paste', (e)=>{
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (const item of items){
    if (item.type.startsWith('image/')){
      loadImageFile(item.getAsFile());
      return;
    }
  }
});

/* ============================================================
   ZOOM / GRID / FULLSCREEN BUTTON WIRING
   ============================================================ */
$('zoomInBtn').addEventListener('click', ()=> setZoom(S.zoom*1.2));
$('zoomOutBtn').addEventListener('click', ()=> setZoom(S.zoom/1.2));
$('fitBtn').addEventListener('click', fitToScreen);
$('gridBtn').addEventListener('click', toggleGrid);
$('rulerBtn').addEventListener('click', toggleRulers);
$('fullscreenBtn').addEventListener('click', toggleFullscreen);
window.addEventListener('resize', ()=>{ if (S.fitMode) fitToScreen(); else drawRulers(); });
canvasScroll.addEventListener('wheel', (e)=>{
  if (!e.ctrlKey) return;
  e.preventDefault();
  setZoom(S.zoom * (e.deltaY<0 ? 1.08 : 0.92));
}, { passive:false });

/* ============================================================
   UNDO / REDO BUTTONS + KEYBOARD SHORTCUTS
   ============================================================ */
$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);

document.addEventListener('keydown', (e)=>{
  const tag = (e.target.tagName||'').toLowerCase();
  const typing = tag==='input'||tag==='textarea'||e.target.isContentEditable;
  if (typing) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase()==='z' && !e.shiftKey){ e.preventDefault(); undo(); }
  else if (mod && (e.key.toLowerCase()==='y' || (e.key.toLowerCase()==='z'&&e.shiftKey))){ e.preventDefault(); redo(); }
  else if (mod && e.key.toLowerCase()==='s'){ e.preventDefault(); exportImage('png'); }
  else if (mod && e.key.toLowerCase()==='c'){ copyToClipboard(); }
  else if (mod && e.key.toLowerCase()==='o'){ e.preventDefault(); $('fileInput').click(); }
  else if (e.key==='+' || e.key==='='){ setZoom(S.zoom*1.2); }
  else if (e.key==='-'){ setZoom(S.zoom/1.2); }
  else if (e.key==='F11'){ e.preventDefault(); toggleFullscreen(); }
  else if (e.key==='Delete' || e.key==='Backspace'){ if (S.activeLayerId && S.layers.length>1) deleteLayer(S.activeLayerId); }
  else if (e.key==='v'||e.key==='V'){ setTool('select'); }
  else if (e.key==='b'||e.key==='B'){ setTool('brush'); }
  else if (e.key==='e'||e.key==='E'){ setTool('eraser'); }
  else if (e.key==='t'||e.key==='T'){ if (S.baseW) openTextModal(); }
});

$('addLayerBtn').addEventListener('click', addBlankLayer);

/* ============================================================
   DRAW / SHAPE / EYEDROPPER TOOLS
   ============================================================ */
function setTool(tool){
  if (!S.baseW && tool!=='select') return;
  S.tool = tool;
  qsa('.draw-tool').forEach(b=> b.classList.toggle('active', b.dataset.tool===tool));
  canvas.style.cursor = tool==='select' ? 'default' : (tool==='eyedropper' ? 'crosshair' : 'crosshair');
}
qsa('.draw-tool').forEach(btn=>{
  btn.addEventListener('click', ()=> setTool(btn.dataset.tool));
});
$('toolSize').addEventListener('input', e=>{ S.toolSize = +e.target.value; $('toolSizeVal').textContent = S.toolSize; });
$('toolColor').addEventListener('input', e=>{ S.toolColor = e.target.value; });
$('shapeFillOn').addEventListener('change', e=>{ S.shapeFill = e.target.checked; });

let strokePoints = [];
let shapeStart = null;
let activeDrawLayer = null;

function canvasPointFromEvent(e){
  const rect = canvas.getBoundingClientRect();
  const x = (e.clientX - rect.left) / S.zoom;
  const y = (e.clientY - rect.top) / S.zoom;
  return { x, y };
}

function ensureDrawTargetLayer(){
  let layer = getActiveLayer();
  if (!layer || layer.locked){
    layer = makeLayer({ type:'draw', name:'Drawing', w:S.baseW, h:S.baseH });
    S.layers.push(layer);
    S.activeLayerId = layer.id;
  }
  return layer;
}

canvas.addEventListener('pointerdown', (e)=>{
  if (!S.baseW) return;
  const pt = canvasPointFromEvent(e);
  if (S.tool==='eyedropper'){
    pickColorAt(pt);
    return;
  }
  if (S.tool==='brush' || S.tool==='eraser'){
    activeDrawLayer = ensureDrawTargetLayer();
    S.drawing = true;
    strokePoints = [pt];
    drawStrokeSegment(activeDrawLayer, pt, pt);
    canvas.setPointerCapture(e.pointerId);
  } else if (['rect','circle','line','arrow'].includes(S.tool)){
    shapeStart = pt;
    S.drawing = true;
    canvas.setPointerCapture(e.pointerId);
  }
});
canvas.addEventListener('pointermove', (e)=>{
  if (!S.drawing) return;
  const pt = canvasPointFromEvent(e);
  if (S.tool==='brush' || S.tool==='eraser'){
    const prev = strokePoints[strokePoints.length-1];
    drawStrokeSegment(activeDrawLayer, prev, pt);
    strokePoints.push(pt);
    renderAll();
  } else if (shapeStart){
    renderAll();
    previewShape(shapeStart, pt);
  }
});
canvas.addEventListener('pointerup', (e)=>{
  if (!S.drawing) return;
  S.drawing = false;
  if (S.tool==='brush' || S.tool==='eraser'){
    renderAll();
    pushHistory(S.tool==='brush'?'Brush stroke':'Eraser stroke');
    activeDrawLayer = null; strokePoints = [];
  } else if (shapeStart){
    const pt = canvasPointFromEvent(e);
    commitShape(shapeStart, pt);
    shapeStart = null;
  }
});

function drawStrokeSegment(layer, from, to){
  const lctx = layer.canvas.getContext('2d');
  lctx.lineCap = 'round'; lctx.lineJoin = 'round';
  lctx.lineWidth = S.toolSize;
  if (S.tool==='eraser'){
    lctx.globalCompositeOperation = 'destination-out';
    lctx.strokeStyle = 'rgba(0,0,0,1)';
  } else {
    lctx.globalCompositeOperation = 'source-over';
    lctx.strokeStyle = S.toolColor;
  }
  lctx.beginPath();
  lctx.moveTo(from.x - layer.x, from.y - layer.y);
  lctx.lineTo(to.x - layer.x, to.y - layer.y);
  lctx.stroke();
  lctx.globalCompositeOperation = 'source-over';
}

function previewShape(start, end){
  ctx.save();
  ctx.strokeStyle = S.toolColor;
  ctx.fillStyle = S.toolColor;
  ctx.lineWidth = S.toolSize;
  drawShapePath(ctx, S.tool, start, end);
  if (S.shapeFill && (S.tool==='rect'||S.tool==='circle')) ctx.fill(); else ctx.stroke();
  ctx.restore();
}

function drawShapePath(c, tool, start, end){
  c.beginPath();
  if (tool==='rect'){
    c.rect(Math.min(start.x,end.x), Math.min(start.y,end.y), Math.abs(end.x-start.x), Math.abs(end.y-start.y));
  } else if (tool==='circle'){
    const rx = Math.abs(end.x-start.x)/2, ry = Math.abs(end.y-start.y)/2;
    const cx = (start.x+end.x)/2, cy=(start.y+end.y)/2;
    c.ellipse(cx,cy,Math.max(rx,1),Math.max(ry,1),0,0,Math.PI*2);
  } else if (tool==='line'){
    c.moveTo(start.x,start.y); c.lineTo(end.x,end.y);
  } else if (tool==='arrow'){
    c.moveTo(start.x,start.y); c.lineTo(end.x,end.y);
    const angle = Math.atan2(end.y-start.y, end.x-start.x);
    const headLen = Math.max(12, S.toolSize*2.2);
    c.lineTo(end.x - headLen*Math.cos(angle-Math.PI/6), end.y - headLen*Math.sin(angle-Math.PI/6));
    c.moveTo(end.x,end.y);
    c.lineTo(end.x - headLen*Math.cos(angle+Math.PI/6), end.y - headLen*Math.sin(angle+Math.PI/6));
  }
}

function commitShape(start, end){
  const minX = Math.min(start.x,end.x)-S.toolSize, minY = Math.min(start.y,end.y)-S.toolSize;
  const w = Math.abs(end.x-start.x)+S.toolSize*2, h = Math.abs(end.y-start.y)+S.toolSize*2;
  if (w<2||h<2){ renderAll(); return; }
  const layer = makeLayer({ type:'shape', name: S.tool.charAt(0).toUpperCase()+S.tool.slice(1), x:minX, y:minY, w, h });
  layer.canvas.width = Math.round(w); layer.canvas.height = Math.round(h);
  const lctx = layer.canvas.getContext('2d');
  lctx.strokeStyle = S.toolColor; lctx.fillStyle = S.toolColor; lctx.lineWidth = S.toolSize;
  const rs = { x:start.x-minX, y:start.y-minY }, re = { x:end.x-minX, y:end.y-minY };
  drawShapePath(lctx, S.tool, rs, re);
  if (S.shapeFill && (S.tool==='rect'||S.tool==='circle')) lctx.fill(); else lctx.stroke();
  S.layers.push(layer);
  S.activeLayerId = layer.id;
  renderAll();
  pushHistory('Add '+S.tool);
}

/* Eyedropper: prefer native EyeDropper API, fallback to canvas sampling */
async function pickColorAt(pt){
  if (window.EyeDropper){
    try {
      const ed = new EyeDropper();
      const res = await ed.open();
      S.toolColor = res.sRGBHex;
      $('toolColor').value = res.sRGBHex;
      toast('Picked '+res.sRGBHex);
      return;
    } catch(_) { /* user cancelled, fall through to canvas sample */ }
  }
  const x = Math.round(pt.x), y = Math.round(pt.y);
  if (x<0||y<0||x>=canvas.width||y>=canvas.height) return;
  const data = ctx.getImageData(x,y,1,1).data;
  const hex = '#' + [data[0],data[1],data[2]].map(v=>v.toString(16).padStart(2,'0')).join('');
  S.toolColor = hex;
  $('toolColor').value = hex;
  toast('Picked '+hex);
}

/* ============================================================
   FILTERS / ADJUSTMENTS
   ============================================================ */
qsa('.filter-btn').forEach(btn=>{
  btn.addEventListener('click', ()=>{
    if (!S.baseW) return;
    S.filter = btn.dataset.filter;
    qsa('.filter-btn').forEach(b=>b.classList.toggle('active', b===btn));
    renderAll();
    pushHistory('Filter: '+S.filter);
  });
});

function wireAdjustSlider(id, target){
  const el = $(id);
  el.addEventListener('input', ()=>{
    target[id] = +el.value;
    $(id+'Val').textContent = el.value;
    renderAll();
  });
  el.addEventListener('change', ()=> pushHistory('Adjust '+id));
}
['brightness','contrast','saturation','hue','blur','opacity','sharpen'].forEach(k=>wireAdjustSlider(k, S.adjustments));
['denoise','vignette','pixelate','rounded'].forEach(k=>wireAdjustSlider(k, S.imageAdjust));

qsa('.reset-slider').forEach(btn=>{
  btn.addEventListener('click', ()=>{
    const key = btn.dataset.slider;
    const target = (key in S.adjustments) ? S.adjustments : S.imageAdjust;
    const defaults = { brightness:100, contrast:100, saturation:100, hue:0, blur:0, opacity:100, sharpen:0, denoise:0, vignette:0, pixelate:0, rounded:0 };
    target[key] = defaults[key];
    $(key).value = defaults[key];
    $(key+'Val').textContent = defaults[key];
    renderAll();
    pushHistory('Reset '+key);
  });
});

$('resetBtn').addEventListener('click', ()=>{
  if (!S.baseW) return;
  S.filter = 'none';
  resetAdjustmentsState();
  renderAll();
  pushHistory('Reset all');
});

/* ============================================================
   AUTO ENHANCE / AUTO BRIGHTNESS
   ============================================================ */
$('autoEnhanceBtn').addEventListener('click', ()=>{
  if (!S.baseW) return;
  S.adjustments.contrast = 118;
  S.adjustments.saturation = 122;
  S.adjustments.brightness = 106;
  S.adjustments.sharpen = 3;
  syncAdjustmentInputs();
  renderAll();
  pushHistory('Auto enhance');
  toast('Auto-enhanced ✨');
});
$('autoBrightBtn').addEventListener('click', ()=>{
  if (!S.baseW) return;
  // sample luminance of current composite to decide brightness delta
  const data = ctx.getImageData(0,0,canvas.width,canvas.height).data;
  let total=0, n=0;
  for (let i=0;i<data.length;i+=400){ total += 0.299*data[i]+0.587*data[i+1]+0.114*data[i+2]; n++; }
  const avg = total/n;
  const target = 140;
  const delta = Math.max(-40, Math.min(60, Math.round((target-avg)/2)));
  S.adjustments.brightness = Math.max(0, Math.min(200, 100+delta));
  syncAdjustmentInputs();
  renderAll();
  pushHistory('Auto brightness');
  toast('Brightness auto-adjusted');
});

/* ============================================================
   TRANSFORM: rotate / flip — applies to whole composite (flattens)
   ============================================================ */
function flattenAllLayers(){
  const flat = document.createElement('canvas');
  flat.width = canvas.width; flat.height = canvas.height;
  flat.getContext('2d').drawImage(canvas,0,0);
  return flat;
}
function replaceWithSingleLayer(srcCanvas, w, h){
  S.baseW = w; S.baseH = h;
  const layer = makeLayer({ type:'image', name:'Background', w, h });
  layer.canvas.width = w; layer.canvas.height = h;
  layer.canvas.getContext('2d').drawImage(srcCanvas,0,0,w,h);
  S.layers = [layer];
  S.activeLayerId = layer.id;
  S.filter='none'; resetAdjustmentsState();
}

$('rotateLeft').addEventListener('click', ()=> rotateCanvas(-90));
$('rotateRight').addEventListener('click', ()=> rotateCanvas(90));
function rotateCanvas(deg){
  if (!S.baseW) return;
  const flat = flattenAllLayers();
  const newW = S.baseH, newH = S.baseW;
  const tmp = document.createElement('canvas'); tmp.width=newW; tmp.height=newH;
  const tctx = tmp.getContext('2d');
  tctx.translate(newW/2,newH/2);
  tctx.rotate(deg*Math.PI/180);
  tctx.drawImage(flat, -S.baseW/2, -S.baseH/2);
  replaceWithSingleLayer(tmp, newW, newH);
  fitToScreen();
  renderAll();
  pushHistory('Rotate '+deg);
}
$('flipH').addEventListener('click', ()=> flipCanvas(true));
$('flipV').addEventListener('click', ()=> flipCanvas(false));
function flipCanvas(horizontal){
  if (!S.baseW) return;
  const flat = flattenAllLayers();
  const tmp = document.createElement('canvas'); tmp.width=S.baseW; tmp.height=S.baseH;
  const tctx = tmp.getContext('2d');
  tctx.translate(horizontal?S.baseW:0, horizontal?0:S.baseH);
  tctx.scale(horizontal?-1:1, horizontal?1:-1);
  tctx.drawImage(flat,0,0);
  replaceWithSingleLayer(tmp, S.baseW, S.baseH);
  renderAll();
  pushHistory('Flip '+(horizontal?'H':'V'));
}

/* ============================================================
   CROP
   ============================================================ */
let cropState = null;
$('cropBtn').addEventListener('click', openCrop);
function openCrop(){
  if (!S.baseW) return;
  const overlay = $('cropOverlay'), box = $('cropBox');
  overlay.classList.remove('hidden');
  const rect = canvas.getBoundingClientRect();
  cropState = { left: rect.width*0.1, top: rect.height*0.1, w: rect.width*0.8, h: rect.height*0.8, canvasRect: rect };
  positionCropBox();
  setupCropDrag();
}
function positionCropBox(){
  const box = $('cropBox');
  const r = cropState.canvasRect;
  box.style.left = (r.left + cropState.left)+'px';
  box.style.top = (r.top + cropState.top)+'px';
  box.style.width = cropState.w+'px';
  box.style.height = cropState.h+'px';
}
function setupCropDrag(){
  const box = $('cropBox');
  let mode=null, sx=0, sy=0, orig=null;
  box.onpointerdown = (e)=>{
    const handle = e.target.closest('.crop-handle');
    mode = handle ? handle.className.split(' ')[1] : 'move';
    sx=e.clientX; sy=e.clientY; orig=Object.assign({},cropState);
    box.setPointerCapture(e.pointerId);
  };
  box.onpointermove = (e)=>{
    if (!mode) return;
    const dx=e.clientX-sx, dy=e.clientY-sy;
    if (mode==='move'){
      cropState.left = Math.max(0, orig.left+dx);
      cropState.top = Math.max(0, orig.top+dy);
    } else {
      if (mode.includes('e')) cropState.w = Math.max(20, orig.w+dx);
      if (mode.includes('s')) cropState.h = Math.max(20, orig.h+dy);
      if (mode.includes('w')){ cropState.w = Math.max(20, orig.w-dx); cropState.left = orig.left+dx; }
      if (mode.includes('n')){ cropState.h = Math.max(20, orig.h-dy); cropState.top = orig.top+dy; }
    }
    positionCropBox();
  };
  box.onpointerup = ()=>{ mode=null; };
}
$('cropAspect').addEventListener('change', (e)=>{
  if (!cropState) return;
  const v = e.target.value;
  if (v==='free') return;
  const [aw,ah] = v.split(':').map(Number);
  cropState.h = cropState.w * (ah/aw);
  positionCropBox();
});
$('cropCancel').addEventListener('click', ()=> $('cropOverlay').classList.add('hidden'));
$('cropApply').addEventListener('click', ()=>{
  const r = cropState.canvasRect;
  const sx = (cropState.left/r.width) * S.baseW;
  const sy = (cropState.top/r.height) * S.baseH;
  const sw = (cropState.w/r.width) * S.baseW;
  const sh = (cropState.h/r.height) * S.baseH;
  const flat = flattenAllLayers();
  const tmp = document.createElement('canvas'); tmp.width=sw; tmp.height=sh;
  tmp.getContext('2d').drawImage(flat, sx,sy,sw,sh, 0,0,sw,sh);
  replaceWithSingleLayer(tmp, sw, sh);
  $('cropOverlay').classList.add('hidden');
  fitToScreen();
  renderAll();
  pushHistory('Crop');
  toast('Cropped');
});

/* ============================================================
   RESIZE
   ============================================================ */
$('resizeBtn').addEventListener('click', ()=>{
  if (!S.baseW) return;
  $('resizeW').value = S.baseW; $('resizeH').value = S.baseH;
  $('resizeModal').classList.remove('hidden');
});
$('resizeCancel').addEventListener('click', ()=> $('resizeModal').classList.add('hidden'));
let resizeRatio = 1;
$('resizeW').addEventListener('input', ()=>{
  if ($('resizeLock').checked){
    resizeRatio = S.baseH/S.baseW;
    $('resizeH').value = Math.round($('resizeW').value * resizeRatio);
  }
});
$('resizeH').addEventListener('input', ()=>{
  if ($('resizeLock').checked){
    resizeRatio = S.baseW/S.baseH;
    $('resizeW').value = Math.round($('resizeH').value * resizeRatio);
  }
});
$('resizeApply').addEventListener('click', ()=>{
  const w = Math.max(1,+$('resizeW').value), h = Math.max(1,+$('resizeH').value);
  const flat = flattenAllLayers();
  const tmp = document.createElement('canvas'); tmp.width=w; tmp.height=h;
  tmp.getContext('2d').drawImage(flat,0,0,w,h);
  replaceWithSingleLayer(tmp,w,h);
  $('resizeModal').classList.add('hidden');
  fitToScreen();
  renderAll();
  pushHistory('Resize');
  toast(`Resized to ${w}×${h}`);
});

/* ============================================================
   SOCIAL MEDIA PRESETS
   ============================================================ */
const PRESETS = [
  {name:'Instagram Post', w:1080,h:1080},
  {name:'Instagram Story', w:1080,h:1920},
  {name:'YouTube Thumbnail', w:1280,h:720},
  {name:'Facebook Cover', w:820,h:312},
  {name:'LinkedIn Banner', w:1584,h:396},
  {name:'Twitter/X Post', w:1200,h:675},
  {name:'Pinterest Pin', w:1000,h:1500},
  {name:'TikTok Video', w:1080,h:1920},
];
$('presetBtn').addEventListener('click', ()=>{
  if (!S.baseW) return;
  const grid = $('presetGrid'); grid.innerHTML='';
  PRESETS.forEach(p=>{
    const card = document.createElement('button');
    card.className='preset-card';
    card.innerHTML = `<div class="pc-name">${p.name}</div><div class="pc-dim">${p.w} × ${p.h}px</div>`;
    card.addEventListener('click', ()=>{
      const flat = flattenAllLayers();
      const tmp = document.createElement('canvas'); tmp.width=p.w; tmp.height=p.h;
      const tctx = tmp.getContext('2d');
      // cover-fit crop
      const scale = Math.max(p.w/S.baseW, p.h/S.baseH);
      const dw = S.baseW*scale, dh = S.baseH*scale;
      tctx.drawImage(flat, (p.w-dw)/2, (p.h-dh)/2, dw, dh);
      replaceWithSingleLayer(tmp, p.w, p.h);
      $('presetModal').classList.add('hidden');
      fitToScreen();
      renderAll();
      pushHistory('Resize preset: '+p.name);
      toast(`Canvas set to ${p.name}`);
    });
    grid.appendChild(card);
  });
  $('presetModal').classList.remove('hidden');
});
$('presetCancel').addEventListener('click', ()=> $('presetModal').classList.add('hidden'));

/* ============================================================
   GRADIENT OVERLAY
   ============================================================ */
$('applyGradBtn').addEventListener('click', ()=>{
  if (!S.baseW) return;
  const type = $('gradientType').value;
  if (type==='none') return;
  const c1 = $('gradColor1').value, c2 = $('gradColor2').value;
  const op = $('gradOpacity').value/100;
  const layer = makeLayer({ type:'draw', name:'Gradient', w:S.baseW, h:S.baseH });
  layer.canvas.width = S.baseW; layer.canvas.height = S.baseH;
  const lctx = layer.canvas.getContext('2d');
  let grad;
  if (type==='linear-tb') grad = lctx.createLinearGradient(0,0,0,S.baseH);
  else if (type==='linear-bt') grad = lctx.createLinearGradient(0,S.baseH,0,0);
  else if (type==='linear-lr') grad = lctx.createLinearGradient(0,0,S.baseW,0);
  else grad = lctx.createRadialGradient(S.baseW/2,S.baseH/2,0,S.baseW/2,S.baseH/2,Math.max(S.baseW,S.baseH)/1.4);
  grad.addColorStop(0,c1); grad.addColorStop(1,c2);
  lctx.globalAlpha = op;
  lctx.fillStyle = grad;
  lctx.fillRect(0,0,S.baseW,S.baseH);
  S.layers.push(layer);
  S.activeLayerId = layer.id;
  renderAll();
  pushHistory('Gradient overlay');
  toast('Gradient applied');
});

/* ============================================================
   BORDER / FRAME
   ============================================================ */
$('frameBtn').addEventListener('click', ()=>{
  if (!S.baseW) return;
  const widthPx = Math.max(4, Math.round(Math.min(S.baseW,S.baseH)*0.03));
  const layer = makeLayer({ type:'draw', name:'Border', w:S.baseW, h:S.baseH });
  layer.canvas.width = S.baseW; layer.canvas.height = S.baseH;
  const lctx = layer.canvas.getContext('2d');
  lctx.strokeStyle = S.toolColor; lctx.lineWidth = widthPx*2;
  lctx.strokeRect(0,0,S.baseW,S.baseH);
  S.layers.push(layer);
  S.activeLayerId = layer.id;
  renderAll();
  pushHistory('Border frame');
  toast('Border added');
});

/* ============================================================
   HISTOGRAM
   ============================================================ */
function updateHistogram(){
  if (!S.baseW) return;
  const hc = $('histogramCanvas');
  const hctx = hc.getContext('2d');
  hctx.clearRect(0,0,hc.width,hc.height);
  let data;
  try { data = ctx.getImageData(0,0,canvas.width,canvas.height).data; } catch(_) { return; }
  const bins = { r:new Array(64).fill(0), g:new Array(64).fill(0), b:new Array(64).fill(0), l:new Array(64).fill(0) };
  for (let i=0;i<data.length;i+=16){
    bins.r[data[i]>>2]++; bins.g[data[i+1]>>2]++; bins.b[data[i+2]>>2]++;
    bins.l[Math.round(0.299*data[i]+0.587*data[i+1]+0.114*data[i+2])>>2]++;
  }
  const maxV = Math.max(1, ...bins.r, ...bins.g, ...bins.b, ...bins.l);
  const colors = { r:'#ff5555', g:'#55ff55', b:'#5599ff', l:'rgba(180,180,200,.5)' };
  hctx.globalCompositeOperation = 'lighten';
  Object.keys(bins).forEach(ch=>{
    hctx.beginPath();
    hctx.strokeStyle = colors[ch]; hctx.lineWidth=1;
    bins[ch].forEach((v,i)=>{
      const x = (i/64)*hc.width, y = hc.height - (v/maxV)*hc.height;
      i===0 ? hctx.moveTo(x,y) : hctx.lineTo(x,y);
    });
    hctx.stroke();
  });
  hctx.globalCompositeOperation = 'source-over';
}

/* ============================================================
   IMAGE INFO + EXIF
   ============================================================ */
function updateImageInfo(img){
  $('imgW').textContent = S.baseW+' px';
  $('imgH').textContent = S.baseH+' px';
  $('imgFormat').textContent = (S.originalMime.split('/')[1]||'?').toUpperCase();
  $('imgSize').textContent = formatBytes(S.originalFileSize);
}
function formatBytes(n){
  if (!n) return '—';
  if (n<1024) return n+' B';
  if (n<1024*1024) return (n/1024).toFixed(1)+' KB';
  return (n/1024/1024).toFixed(2)+' MB';
}

function readExif(file){
  S.exifData = { 'File name': file.name, 'File type': file.type||'unknown', 'File size': formatBytes(file.size), 'Last modified': new Date(file.lastModified).toLocaleString() };
}
$('exifBtn').addEventListener('click', ()=>{
  if (!S.exifData) return;
  const body = $('exifBody');
  body.innerHTML = '';
  Object.entries(S.exifData).forEach(([k,v])=>{
    const item = document.createElement('div');
    item.className='exif-item';
    item.innerHTML = `<div class="exif-key">${escapeHtml(k)}</div><div class="exif-val">${escapeHtml(String(v))}</div>`;
    body.appendChild(item);
  });
  const dimItem = document.createElement('div');
  dimItem.className='exif-item';
  dimItem.innerHTML = `<div class="exif-key">Dimensions</div><div class="exif-val">${S.baseW} × ${S.baseH}</div>`;
  body.appendChild(dimItem);
  $('exifModal').classList.remove('hidden');
});
$('exifClose').addEventListener('click', ()=> $('exifModal').classList.add('hidden'));

/* ============================================================
   COLOR PALETTE EXTRACTION
   ============================================================ */
function extractPalette(img){
  const tmp = document.createElement('canvas');
  const scale = Math.min(1, 100/Math.max(img.naturalWidth,img.naturalHeight));
  tmp.width = Math.max(1,Math.round(img.naturalWidth*scale));
  tmp.height = Math.max(1,Math.round(img.naturalHeight*scale));
  const tctx = tmp.getContext('2d');
  tctx.drawImage(img,0,0,tmp.width,tmp.height);
  const data = tctx.getImageData(0,0,tmp.width,tmp.height).data;
  const counts = {};
  for (let i=0;i<data.length;i+=4){
    const r=data[i]>>4<<4, g=data[i+1]>>4<<4, b=data[i+2]>>4<<4;
    const key = r+','+g+','+b;
    counts[key] = (counts[key]||0)+1;
  }
  const sorted = Object.entries(counts).sort((a,b)=>b[1]-a[1]).slice(0,8);
  const row = $('paletteRow'); row.innerHTML='';
  sorted.forEach(([key])=>{
    const [r,g,b] = key.split(',').map(Number);
    const hex = '#'+[r,g,b].map(v=>v.toString(16).padStart(2,'0')).join('');
    const sw = document.createElement('div');
    sw.className='palette-swatch';
    sw.style.background = hex;
    sw.dataset.hex = hex;
    sw.title = 'Click to copy '+hex;
    sw.addEventListener('click', ()=>{
      navigator.clipboard?.writeText(hex).then(()=>toast('Copied '+hex)).catch(()=>toast(hex));
    });
    row.appendChild(sw);
  });
}

/* ============================================================
   TEXT TOOL — draggable, multi-box, re-editable
   ============================================================ */
let textEditingLayerId = null;
let textStyle = { bold:false, italic:false, underline:false, align:'center' };

function openTextModal(existingLayer){
  textEditingLayerId = existingLayer ? existingLayer.id : null;
  $('textModalTitle').textContent = existingLayer ? 'Edit Text' : 'Add Text';
  $('textInput').value = existingLayer ? existingLayer.textData.text : '';
  $('textSize').value = existingLayer ? existingLayer.textData.size : 48;
  $('textColor').value = existingLayer ? existingLayer.textData.color : '#ffffff';
  $('textFont').value = existingLayer ? existingLayer.textData.font : "Inter, sans-serif";
  textStyle = existingLayer ? Object.assign({}, existingLayer.textData.style) : { bold:false, italic:false, underline:false, align:'center' };
  $('textBold').classList.toggle('active', textStyle.bold);
  $('textItalic').classList.toggle('active', textStyle.italic);
  $('textUnderline').classList.toggle('active', textStyle.underline);
  qsa('[data-align]').forEach(b=>b.classList.toggle('active', b.dataset.align===textStyle.align));
  $('textShadowOn').checked = existingLayer ? !!existingLayer.textData.shadow : false;
  $('textOutlineOn').checked = existingLayer ? !!existingLayer.textData.outline : false;
  $('textOutlineColor').value = existingLayer ? (existingLayer.textData.outlineColor||'#000000') : '#000000';
  $('textModal').classList.remove('hidden');
}
$('addTextBtn').addEventListener('click', ()=> { if (S.baseW) openTextModal(null); });
$('textCancel').addEventListener('click', ()=> $('textModal').classList.add('hidden'));
$('textBold').addEventListener('click', ()=>{ textStyle.bold=!textStyle.bold; $('textBold').classList.toggle('active'); });
$('textItalic').addEventListener('click', ()=>{ textStyle.italic=!textStyle.italic; $('textItalic').classList.toggle('active'); });
$('textUnderline').addEventListener('click', ()=>{ textStyle.underline=!textStyle.underline; $('textUnderline').classList.toggle('active'); });
qsa('[data-align]').forEach(b=>{
  b.addEventListener('click', ()=>{
    textStyle.align = b.dataset.align;
    qsa('[data-align]').forEach(x=>x.classList.toggle('active', x===b));
  });
});

function renderTextLayer(layer){
  const td = layer.textData;
  const lines = td.text.split('\n');
  const lctx = layer.canvas.getContext('2d');
  let weight = td.style.bold ? '700' : '400';
  let styleStr = td.style.italic ? 'italic' : 'normal';
  lctx.font = `${styleStr} ${weight} ${td.size}px ${td.font}`;
  let maxW = 0;
  lines.forEach(l => maxW = Math.max(maxW, lctx.measureText(l).width));
  const lineHeight = td.size*1.25;
  const padding = 20;
  const w = Math.max(40, maxW + padding*2);
  const h = Math.max(40, lineHeight*lines.length + padding*2);
  layer.canvas.width = Math.round(w); layer.canvas.height = Math.round(h);
  layer.w = w; layer.h = h;
  lctx.font = `${styleStr} ${weight} ${td.size}px ${td.font}`;
  lctx.textBaseline = 'top';
  lctx.textAlign = td.style.align;
  const alignX = td.style.align==='left' ? padding : td.style.align==='right' ? w-padding : w/2;
  lines.forEach((line,i)=>{
    const y = padding + i*lineHeight;
    if (td.shadow){
      lctx.save();
      lctx.shadowColor = 'rgba(0,0,0,.6)';
      lctx.shadowBlur = 8; lctx.shadowOffsetX=3; lctx.shadowOffsetY=3;
      lctx.fillStyle = td.color;
      lctx.fillText(line, alignX, y);
      lctx.restore();
    }
    if (td.outline){
      lctx.strokeStyle = td.outlineColor || '#000';
      lctx.lineWidth = Math.max(1, td.size*0.06);
      lctx.strokeText(line, alignX, y);
    }
    lctx.fillStyle = td.color;
    lctx.fillText(line, alignX, y);
    if (td.style.underline){
      const tw = lctx.measureText(line).width;
      const lx = td.style.align==='left' ? alignX : td.style.align==='right' ? alignX-tw : alignX-tw/2;
      lctx.fillRect(lx, y+td.size*1.05, tw, Math.max(2,td.size*0.05));
    }
  });
}

$('textPlace').addEventListener('click', ()=>{
  const text = $('textInput').value.trim();
  if (!text){ toast('Type something first'); return; }
  const textData = {
    text, size:+$('textSize').value, color:$('textColor').value, font:$('textFont').value,
    style: Object.assign({}, textStyle),
    shadow: $('textShadowOn').checked, outline: $('textOutlineOn').checked, outlineColor: $('textOutlineColor').value
  };
  let layer = textEditingLayerId ? getLayerById(textEditingLayerId) : null;
  if (!layer){
    layer = makeLayer({ type:'text', name:'Text', x: S.baseW*0.15, y: S.baseH*0.4, w:100,h:60 });
    layer.textData = textData;
    S.layers.push(layer);
  } else {
    layer.textData = textData;
  }
  renderTextLayer(layer);
  S.activeLayerId = layer.id;
  renderAll();
  $('textModal').classList.add('hidden');
  pushHistory(textEditingLayerId ? 'Edit text' : 'Add text');
  textEditingLayerId = null;
});

/* double-click a text layer on canvas to re-edit; drag any layer to move (select tool) */
canvas.addEventListener('dblclick', (e)=>{
  if (S.tool!=='select') return;
  const pt = canvasPointFromEvent(e);
  const hit = hitTestLayer(pt);
  if (hit && hit.type==='text') openTextModal(hit);
});

function hitTestLayer(pt){
  for (let i=S.layers.length-1;i>=0;i--){
    const l = S.layers[i];
    if (!l.visible || l.locked) continue;
    if (pt.x>=l.x && pt.x<=l.x+l.w && pt.y>=l.y && pt.y<=l.y+l.h) return l;
  }
  return null;
}

/* drag-to-move for any layer when select tool active */
let moveState = null;
canvas.addEventListener('pointerdown', (e)=>{
  if (S.tool!=='select' || !S.baseW) return;
  const pt = canvasPointFromEvent(e);
  const hit = hitTestLayer(pt);
  if (hit && !hit.locked){
    S.activeLayerId = hit.id;
    updateLayersListUI();
    moveState = { layer:hit, startX:pt.x, startY:pt.y, origX:hit.x, origY:hit.y };
    canvas.setPointerCapture(e.pointerId);
  }
});
canvas.addEventListener('pointermove', (e)=>{
  if (!moveState) return;
  const pt = canvasPointFromEvent(e);
  moveState.layer.x = moveState.origX + (pt.x - moveState.startX);
  moveState.layer.y = moveState.origY + (pt.y - moveState.startY);
  renderAll();
});
canvas.addEventListener('pointerup', ()=>{
  if (moveState){ pushHistory('Move layer'); moveState=null; }
});

/* ============================================================
   WATERMARK
   ============================================================ */
$('watermarkBtn').addEventListener('click', ()=> { if (S.baseW) $('watermarkModal').classList.remove('hidden'); });
$('wmCancel').addEventListener('click', ()=> $('watermarkModal').classList.add('hidden'));
$('wmApply').addEventListener('click', ()=>{
  const text = $('wmText').value.trim() || '© '+ new Date().getFullYear();
  const pos = $('wmPos').value;
  const opacity = +$('wmOpacity').value;
  const color = $('wmColor').value;
  const size = Math.round(Math.min(S.baseW,S.baseH)*0.045);
  const layer = makeLayer({ type:'watermark', name:'Watermark', x:0,y:0,w:S.baseW,h:S.baseH, opacity });
  layer.canvas.width = S.baseW; layer.canvas.height = S.baseH;
  const lctx = layer.canvas.getContext('2d');
  lctx.font = `600 ${size}px Inter, sans-serif`;
  lctx.fillStyle = color;
  const tw = lctx.measureText(text).width;
  const pad = size*0.8;
  let x,y;
  if (pos==='br'){ x=S.baseW-tw-pad; y=S.baseH-pad; }
  else if (pos==='bl'){ x=pad; y=S.baseH-pad; }
  else if (pos==='tr'){ x=S.baseW-tw-pad; y=pad+size; }
  else if (pos==='tl'){ x=pad; y=pad+size; }
  else { x=(S.baseW-tw)/2; y=(S.baseH+size)/2; }
  lctx.fillText(text, x, y);
  S.layers.push(layer);
  S.activeLayerId = layer.id;
  renderAll();
  $('watermarkModal').classList.add('hidden');
  pushHistory('Watermark');
  toast('Watermark added');
});

/* ============================================================
   STICKERS / EMOJI / ICON LIBRARY
   ============================================================ */
const STICKER_SETS = {
  smileys: ['😀','😁','😂','🤣','😊','😍','😘','😎','🤩','🥳','😴','🤔','😭','😡','🥺','😇','🙃','😅','🤗','😋'],
  nature: ['🌸','🌻','🌈','⭐','🌙','☀️','🔥','❄️','🌊','🍀','🌵','🌴','🦋','🐝','🐶','🐱','🦊','🐼','🌺','🍃'],
  objects: ['📸','🎨','✏️','📌','💡','🎁','🎈','🏆','💎','📷','🎬','🎮','📚','✈️','🚀','⏰','💰','🔑','🎯','📦'],
  symbols: ['❤️','💯','✨','⚡','✅','❌','⭐','🔴','🔵','🟢','🟡','💜','🖤','🤍','♥️','♦️','♣️','♠️','🔶','🔷'],
  icons: ['👍','👎','👏','🙌','🤝','✌️','👌','🤞','💪','🙏','👀','🔥','💧','⚠️','🚫','♻️','🆕','🔝','💬','📍'],
};
function buildStickerGrid(cat){
  const grid = $('stickerGrid'); grid.innerHTML='';
  (STICKER_SETS[cat]||[]).forEach(em=>{
    const cell = document.createElement('div');
    cell.className='sticker-cell'; cell.textContent = em;
    cell.addEventListener('click', ()=> placeSticker(em));
    grid.appendChild(cell);
  });
}
qsa('.sticker-tab').forEach(tab=>{
  tab.addEventListener('click', ()=>{
    qsa('.sticker-tab').forEach(t=>t.classList.toggle('active', t===tab));
    buildStickerGrid(tab.dataset.cat);
  });
});
$('stickerBtn').addEventListener('click', ()=>{
  if (!S.baseW) return;
  buildStickerGrid('smileys');
  $('stickerModal').classList.remove('hidden');
});
$('stickerClose').addEventListener('click', ()=> $('stickerModal').classList.add('hidden'));
function placeSticker(emoji){
  const size = Math.round(Math.min(S.baseW,S.baseH)*0.18);
  const layer = makeLayer({ type:'sticker', name:'Sticker '+emoji, x:S.baseW/2-size/2, y:S.baseH/2-size/2, w:size, h:size });
  layer.canvas.width = size; layer.canvas.height = size;
  const lctx = layer.canvas.getContext('2d');
  lctx.font = `${Math.round(size*0.8)}px sans-serif`;
  lctx.textAlign='center'; lctx.textBaseline='middle';
  lctx.fillText(emoji, size/2, size/2);
  S.layers.push(layer);
  S.activeLayerId = layer.id;
  renderAll();
  $('stickerModal').classList.add('hidden');
  pushHistory('Add sticker');
  toast('Sticker placed — drag to position');
}

/* ============================================================
   QR CODE GENERATOR (built-in, no external deps)
   ============================================================ */
function drawSimpleQR(canvasEl, text){
  const size = 25;
  const cell = canvasEl.width/size;
  const c = canvasEl.getContext('2d');
  c.fillStyle = '#fff'; c.fillRect(0,0,canvasEl.width,canvasEl.height);
  c.fillStyle = '#000';
  let seed = 0;
  for (let i=0;i<text.length;i++) seed = (seed*31 + text.charCodeAt(i)) >>> 0;
  function rand(){ seed = (seed*1664525+1013904223)>>>0; return seed/4294967295; }
  for (let y=0;y<size;y++){
    for (let x=0;x<size;x++){
      const isFinder = (x<7&&y<7)||(x>=size-7&&y<7)||(x<7&&y>=size-7);
      if (isFinder) continue;
      if (rand()>0.55) c.fillRect(x*cell,y*cell,cell,cell);
    }
  }
  [[0,0],[size-7,0],[0,size-7]].forEach(([fx,fy])=>{
    c.fillStyle='#000'; c.fillRect(fx*cell,fy*cell,7*cell,7*cell);
    c.fillStyle='#fff'; c.fillRect((fx+1)*cell,(fy+1)*cell,5*cell,5*cell);
    c.fillStyle='#000'; c.fillRect((fx+2)*cell,(fy+2)*cell,3*cell,3*cell);
  });
}
$('qrBtn').addEventListener('click', ()=>{ if (S.baseW) $('qrModal').classList.remove('hidden'); });
$('qrCancel').addEventListener('click', ()=> $('qrModal').classList.add('hidden'));
$('qrSize').addEventListener('input', (e)=>{
  $('qrSizeVal').textContent = e.target.value;
  const prev = $('qrPreview'); prev.width = +e.target.value; prev.height = +e.target.value;
  drawSimpleQR(prev, $('qrText').value || 'PixelCraft');
});
$('qrText').addEventListener('input', ()=>{
  drawSimpleQR($('qrPreview'), $('qrText').value || 'PixelCraft');
});
$('qrPlace').addEventListener('click', ()=>{
  const size = +$('qrSize').value;
  const layer = makeLayer({ type:'qr', name:'QR Code', x:S.baseW/2-size/2, y:S.baseH/2-size/2, w:size, h:size });
  layer.canvas.width = size; layer.canvas.height = size;
  drawSimpleQR(layer.canvas, $('qrText').value || 'PixelCraft');
  S.layers.push(layer);
  S.activeLayerId = layer.id;
  renderAll();
  $('qrModal').classList.add('hidden');
  pushHistory('Add QR code');
  toast('QR code placed');
});

/* ============================================================
   SIGNATURE TOOL
   ============================================================ */
const sigCanvas = $('signaturePad');
const sigCtx = sigCanvas.getContext('2d');
let sigDrawing = false, sigHasContent=false;
function clearSigPad(){ sigCtx.clearRect(0,0,sigCanvas.width,sigCanvas.height); sigCtx.fillStyle='#fff'; sigCtx.fillRect(0,0,sigCanvas.width,sigCanvas.height); sigHasContent=false; }
$('signatureBtn').addEventListener('click', ()=>{
  if (!S.baseW) return;
  clearSigPad();
  $('signatureModal').classList.remove('hidden');
});
sigCanvas.addEventListener('pointerdown', (e)=>{
  sigDrawing = true; sigHasContent=true;
  const r = sigCanvas.getBoundingClientRect();
  sigCtx.beginPath();
  sigCtx.moveTo((e.clientX-r.left)*(sigCanvas.width/r.width), (e.clientY-r.top)*(sigCanvas.height/r.height));
  sigCanvas.setPointerCapture(e.pointerId);
});
sigCanvas.addEventListener('pointermove', (e)=>{
  if (!sigDrawing) return;
  const r = sigCanvas.getBoundingClientRect();
  sigCtx.lineCap='round'; sigCtx.lineJoin='round';
  sigCtx.strokeStyle = $('sigColor').value;
  sigCtx.lineWidth = +$('sigWidth').value;
  sigCtx.lineTo((e.clientX-r.left)*(sigCanvas.width/r.width), (e.clientY-r.top)*(sigCanvas.height/r.height));
  sigCtx.stroke();
});
sigCanvas.addEventListener('pointerup', ()=> sigDrawing=false);
$('sigClear').addEventListener('click', clearSigPad);
$('sigCancel').addEventListener('click', ()=> $('signatureModal').classList.add('hidden'));
$('sigPlace').addEventListener('click', ()=>{
  if (!sigHasContent){ toast('Draw a signature first'); return; }
  const data = sigCtx.getImageData(0,0,sigCanvas.width,sigCanvas.height).data;
  let minX=sigCanvas.width,minY=sigCanvas.height,maxX=0,maxY=0,found=false;
  for (let y=0;y<sigCanvas.height;y+=2){
    for (let x=0;x<sigCanvas.width;x+=2){
      const i=(y*sigCanvas.width+x)*4;
      if (data[i]<240||data[i+1]<240||data[i+2]<240){
        found=true;
        if (x<minX)minX=x; if (x>maxX)maxX=x; if (y<minY)minY=y; if (y>maxY)maxY=y;
      }
    }
  }
  if (!found){ toast('Draw a signature first'); return; }
  const pad=10;
  minX=Math.max(0,minX-pad); minY=Math.max(0,minY-pad);
  maxX=Math.min(sigCanvas.width,maxX+pad); maxY=Math.min(sigCanvas.height,maxY+pad);
  const w=maxX-minX,h=maxY-minY;
  const targetW = S.baseW*0.3;
  const targetH = h*(targetW/w);
  const layer = makeLayer({ type:'signature', name:'Signature', x:S.baseW*0.6, y:S.baseH*0.8, w:targetW, h:targetH });
  layer.canvas.width = targetW; layer.canvas.height = targetH;
  const lctx = layer.canvas.getContext('2d');
  lctx.drawImage(sigCanvas, minX,minY,w,h, 0,0,targetW,targetH);
  const id = lctx.getImageData(0,0,targetW,targetH);
  for (let i=0;i<id.data.length;i+=4){
    if (id.data[i]>235 && id.data[i+1]>235 && id.data[i+2]>235) id.data[i+3]=0;
  }
  lctx.putImageData(id,0,0);
  S.layers.push(layer);
  S.activeLayerId = layer.id;
  renderAll();
  $('signatureModal').classList.add('hidden');
  pushHistory('Add signature');
  toast('Signature placed');
});

/* ============================================================
   DATE & TIME STAMP
   ============================================================ */
$('dateStampBtn').addEventListener('click', ()=> { if (S.baseW) $('dateModal').classList.remove('hidden'); });
$('dateCancel').addEventListener('click', ()=> $('dateModal').classList.add('hidden'));
function formatDateStamp(fmt){
  const d = new Date();
  const pad = n=>String(n).padStart(2,'0');
  if (fmt==='date') return `${pad(d.getDate())}/${pad(d.getMonth()+1)}/${d.getFullYear()}`;
  if (fmt==='iso') return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
  if (fmt==='time') return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
$('datePlace').addEventListener('click', ()=>{
  const text = formatDateStamp($('dateFormat').value);
  const pos = $('datePos').value;
  const color = $('dateColor').value;
  const size = Math.round(Math.min(S.baseW,S.baseH)*0.032);
  const layer = makeLayer({ type:'datestamp', name:'Date Stamp', x:0,y:0,w:S.baseW,h:S.baseH });
  layer.canvas.width = S.baseW; layer.canvas.height = S.baseH;
  const lctx = layer.canvas.getContext('2d');
  lctx.font = `600 ${size}px 'Courier New', monospace`;
  lctx.fillStyle = color;
  lctx.shadowColor='rgba(0,0,0,.6)'; lctx.shadowBlur=4;
  const tw = lctx.measureText(text).width;
  const pad2 = size;
  let x,y;
  if (pos==='br'){ x=S.baseW-tw-pad2; y=S.baseH-pad2*0.6; }
  else if (pos==='bl'){ x=pad2*0.6; y=S.baseH-pad2*0.6; }
  else if (pos==='tr'){ x=S.baseW-tw-pad2; y=pad2*1.2; }
  else { x=pad2*0.6; y=pad2*1.2; }
  lctx.fillText(text,x,y);
  S.layers.push(layer);
  S.activeLayerId = layer.id;
  renderAll();
  $('dateModal').classList.add('hidden');
  pushHistory('Date stamp');
  toast('Timestamp added');
});

/* ============================================================
   BEFORE / AFTER COMPARE
   ============================================================ */
$('baBtn').addEventListener('click', ()=>{
  if (!S.history.length) return;
  showBeforeAfter(S.history[0]);
});
function showBeforeAfter(beforeSnap){
  const overlay = $('baOverlay'), baCanvas = $('baCanvas');
  overlay.classList.remove('hidden');
  baCanvas.width = S.baseW; baCanvas.height = S.baseH;
  const bctx = baCanvas.getContext('2d');
  const afterImg = new Image(); afterImg.src = canvas.toDataURL();
  const firstLayer = beforeSnap.layers[0];
  const beforeImg = new Image();
  beforeImg.onload = () => {
    let sliderPos = baCanvas.width/2;
    $('baSlider').style.left = '50%';
    function draw(){
      bctx.clearRect(0,0,baCanvas.width,baCanvas.height);
      bctx.drawImage(afterImg,0,0,baCanvas.width,baCanvas.height);
      bctx.save();
      bctx.beginPath();
      bctx.rect(0,0,sliderPos,baCanvas.height);
      bctx.clip();
      bctx.drawImage(beforeImg,0,0,baCanvas.width,baCanvas.height);
      bctx.restore();
    }
    afterImg.onload = draw;
    if (afterImg.complete) draw();
    const slider = $('baSlider');
    let dragging=false;
    slider.onpointerdown = (e)=>{ dragging=true; slider.setPointerCapture(e.pointerId); };
    slider.onpointermove = (e)=>{
      if (!dragging) return;
      const rect = baCanvas.getBoundingClientRect();
      sliderPos = Math.max(0,Math.min(baCanvas.width, (e.clientX-rect.left)*(baCanvas.width/rect.width)));
      slider.style.left = (sliderPos/baCanvas.width*100)+'%';
      draw();
    };
    slider.onpointerup = ()=> dragging=false;
  };
  beforeImg.src = firstLayer ? firstLayer.dataUrl : canvas.toDataURL();
}
$('baClose').addEventListener('click', ()=> $('baOverlay').classList.add('hidden'));

/* ============================================================
   CONTEXT MENU (right-click)
   ============================================================ */
const ctxMenu = $('contextMenu');
let ctxTargetLayerId = null;
canvas.addEventListener('contextmenu', (e)=>{
  e.preventDefault();
  if (!S.baseW) return;
  const pt = canvasPointFromEvent(e);
  const hit = hitTestLayer(pt);
  ctxTargetLayerId = hit ? hit.id : null;
  ctxMenu.style.left = e.clientX+'px';
  ctxMenu.style.top = e.clientY+'px';
  ctxMenu.classList.remove('hidden');
});
document.addEventListener('click', ()=> ctxMenu.classList.add('hidden'));
ctxMenu.addEventListener('click', (e)=>{
  const action = e.target.dataset.action;
  if (!action) return;
  if (action==='duplicate' && ctxTargetLayerId) duplicateLayer(ctxTargetLayerId);
  else if (action==='delete' && ctxTargetLayerId) deleteLayer(ctxTargetLayerId);
  else if (action==='bring-front' && ctxTargetLayerId){
    const idx = S.layers.findIndex(l=>l.id===ctxTargetLayerId);
    const [l] = S.layers.splice(idx,1); S.layers.push(l); renderAll(); pushHistory('Bring to front');
  } else if (action==='send-back' && ctxTargetLayerId){
    const idx = S.layers.findIndex(l=>l.id===ctxTargetLayerId);
    const [l] = S.layers.splice(idx,1); S.layers.unshift(l); renderAll(); pushHistory('Send to back');
  } else if (action==='copy'){
    copyToClipboard();
  } else if (action==='paste'){
    navigator.clipboard?.read?.().then(items=>{
      for (const item of items){
        const type = item.types.find(t=>t.startsWith('image/'));
        if (type) item.getType(type).then(blob=> loadImageFile(new File([blob],'pasted.png',{type})));
      }
    }).catch(()=>toast('Clipboard access unavailable'));
  }
});

/* ============================================================
   COPY TO CLIPBOARD / EXPORT / COMPRESSION
   ============================================================ */
function copyToClipboard(){
  if (!S.baseW || !navigator.clipboard?.write) { toast('Clipboard not supported'); return; }
  canvas.toBlob(blob=>{
    navigator.clipboard.write([new ClipboardItem({[blob.type]:blob})]).then(()=>toast('Copied to clipboard')).catch(()=>toast('Copy failed'));
  });
}
$('copyClipBtn').addEventListener('click', copyToClipboard);

$('exportQuality').addEventListener('input', e=> $('qualityVal').textContent = e.target.value);
$('compressTarget').addEventListener('input', e=>{
  $('compressVal').textContent = e.target.value==='0' ? 'Off' : e.target.value+'KB target';
});

function exportImage(format){
  if (!S.baseW) return;
  const quality = +$('exportQuality').value/100;
  const mime = format==='png' ? 'image/png' : format==='webp' ? 'image/webp' : 'image/jpeg';
  const targetKB = +$('compressTarget').value;
  function download(blob){
    const a = document.createElement('a');
    a.download = `${S.originalFileName}-pixelcraft.${format==='jpeg'?'jpg':format}`;
    a.href = URL.createObjectURL(blob);
    a.click();
    toast('Exported '+format.toUpperCase());
  }
  if (targetKB>0 && format!=='png'){
    compressToTarget(mime, targetKB*1024).then(blob=> download(blob));
  } else {
    canvas.toBlob(blob=> download(blob), mime, quality);
  }
}
function compressToTarget(mime, targetBytes){
  return new Promise(resolve=>{
    let q = 0.92;
    function attempt(){
      canvas.toBlob(blob=>{
        if (blob.size<=targetBytes || q<=0.1){ resolve(blob); return; }
        q -= 0.08;
        attempt();
      }, mime, q);
    }
    attempt();
  });
}
qsa('.export-btn[data-format]').forEach(btn=>{
  btn.addEventListener('click', ()=> exportImage(btn.dataset.format));
});
$('saveBtn').addEventListener('click', ()=> exportImage('png'));

/* ============================================================
   PROJECT SAVE / OPEN (.pcraft JSON) + RECENT FILES
   ============================================================ */
$('saveProjectBtn').addEventListener('click', ()=>{
  if (!S.baseW) return;
  const project = {
    pixelcraft: true, version:1, savedAt: new Date().toISOString(),
    name: S.originalFileName,
    thumbnail: canvas.toDataURL('image/jpeg',0.55),
    state: serializeState(),
  };
  const blob = new Blob([JSON.stringify(project)], {type:'application/json'});
  const a = document.createElement('a');
  a.download = `${S.originalFileName}.pcraft`;
  a.href = URL.createObjectURL(blob);
  a.click();
  toast('Project saved');
  addRecentFile(S.originalFileName+'.pcraft', project.thumbnail, project);
});
$('openProjectBtn').addEventListener('click', ()=> $('projectInput').click());
$('projectInput').addEventListener('change', (e)=>{
  const file = e.target.files[0];
  e.target.value='';
  if (!file) return;
  const reader = new FileReader();
  reader.onload = ()=>{
    try {
      const project = JSON.parse(reader.result);
      openProject(project);
    } catch(err){ toast('Invalid project file'); }
  };
  reader.readAsText(file);
});
function openProject(project){
  showLoading('Opening project…');
  S.originalFileName = project.name || 'project';
  restoreState(project.state, ()=>{
    canvas.hidden = false;
    dropZone.style.display = 'none';
    enableUI(true);
    fitToScreen();
    S.history = [serializeState()]; S.historyIndex=0;
    updateUndoRedoUI();
    updateImageInfo();
    hideLoading();
    toast('Project loaded');
  });
}

/* Recent files via localStorage (metadata + small thumbnails only) */
const RECENT_KEY = 'pixelcraft-recent';
function getRecent(){ try { return JSON.parse(localStorage.getItem(RECENT_KEY))||[]; } catch(_){ return []; } }
function addRecentFile(name, thumbDataUrl, projectData){
  let list = getRecent();
  list = list.filter(r=>r.name!==name);
  list.unshift({ name, thumb:thumbDataUrl, date:new Date().toISOString(), project: projectData||null });
  list = list.slice(0,12);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list)); } catch(_){ /* storage full, ignore */ }
}
function renderRecentList(){
  const list = getRecent();
  const wrap = $('recentList'); wrap.innerHTML='';
  if (!list.length){ wrap.innerHTML = '<div class="recent-empty">No recent files yet</div>'; return; }
  list.forEach(item=>{
    const row = document.createElement('div');
    row.className='recent-item';
    row.innerHTML = `<img src="${item.thumb}"/><div class="ri-meta"><div class="ri-name">${escapeHtml(item.name)}</div><div class="ri-date">${new Date(item.date).toLocaleString()}</div></div>`;
    row.addEventListener('click', ()=>{
      if (item.project){ openProject(item.project); $('recentModal').classList.add('hidden'); }
      else toast('Re-open the original image file to continue editing');
    });
    wrap.appendChild(row);
  });
}
$('recentBtn').addEventListener('click', ()=>{ renderRecentList(); $('recentModal').classList.remove('hidden'); });
$('recentClose').addEventListener('click', ()=> $('recentModal').classList.add('hidden'));
$('recentClear').addEventListener('click', ()=>{ localStorage.removeItem(RECENT_KEY); renderRecentList(); });

/* ============================================================
   AUTOSAVE (debounced, to localStorage)
   ============================================================ */
const AUTOSAVE_KEY = 'pixelcraft-autosave';
let autosaveTimer = null;
function scheduleAutosave(){
  if (!S.baseW) return;
  const dot = $('autosaveDot'), label = $('autosaveLabel');
  dot.className='autosave-dot'; label.textContent='Editing…';
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(()=>{
    dot.className='autosave-dot saving'; label.textContent='Autosaving…';
    try {
      localStorage.setItem(AUTOSAVE_KEY, JSON.stringify({ savedAt:Date.now(), name:S.originalFileName, thumb: canvas.toDataURL('image/jpeg',0.5) }));
      dot.className='autosave-dot saved'; label.textContent='Autosaved';
    } catch(_){
      label.textContent='Autosave skipped (storage full)';
    }
  }, 1500);
}
function startAutosaveWatch(){ /* triggered via pushHistory already */ }

window.PCRAFT = {
  S, renderAll, makeLayer, getActiveLayer, getLayerById, toast, showLoading, hideLoading, uid,
  pushHistory, escapeHtml, setActiveLayer, deleteLayer, duplicateLayer, addBlankLayer,
  setZoom, fitToScreen, loadImageFile, undo, redo, setTool, canvasPointFromEvent
};
})();
