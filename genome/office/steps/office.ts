// M4 — the office easter egg: the SAME event stream the serious panel eats, projected as a
// pixel-art office (style: top-down 32px grid, warm oak/mahogany, clean minimal pixels — an
// homage to "Pixel Life: Office Essentials"; every sprite here is hand-drawn, no external
// assets). HONESTY RULE: no event — no animation. A worker types only when its cell logged a
// step; papers walk to the human desk only on needs_human; the nurse does rounds only on a
// sweep event. Idle workers just breathe and sip coffee — cosmetic, never "work".
//
// Server-side this is a static page; everything moves client-side off /roster.json (who
// works here) and /events (SSE). Cell names land in the DOM via textContent — never innerHTML.
export function renderOffice(opts: { dashboardUrl?: string; inboxUrl?: string } = {}): string {
  // Relative by default: the organism has one door and mounts every cell at /cell/<name>/, so no page
  // carries a host or a port — there is nothing here that can point at a dead one.
  const back = opts.dashboardUrl ?? "/cell/dashboard/";
  const inboxUrl = (opts.inboxUrl ?? "/cell/human-inbox/").replace(/\/$/, "");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>stem-cell · office</title>
<style>
:root{--bg:#0d1117;--fg:#e6edf3;--muted:#8b949e}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;display:flex;flex-direction:column;align-items:center;gap:8px;padding:16px}
a{color:#58a6ff;text-decoration:none}a:hover{text-decoration:underline}
canvas{image-rendering:pixelated;width:min(96vw,1440px);height:auto;border:1px solid #30363d;border-radius:8px;background:#0a0d12}
#bar{display:flex;gap:16px;align-items:center;width:min(96vw,1440px);justify-content:space-between}
#legendbox{color:var(--muted);font-size:12px}
</style></head><body>
<div id="bar"><span><a href="${back}">← organism</a> <a href="${inboxUrl}/" style="margin-left:10px">🖐 human-inbox</a></span><div id="legendbox">real state: a pile on the desk = the queue · red crumpled paper = dead letters · zZ at the desk = budget spent (asleep) · ! = last step failed/needs_human · monitor on = worked recently · 90 s without events → chill zone · + = the doctor on rounds</div></div>
<canvas id="c" width="1440" height="900"></canvas>
<div class="muted" id="sub" style="color:var(--muted);font-size:12px">connecting…</div>
<script>
"use strict";
const cv = document.getElementById("c"), ctx = cv.getContext("2d");
ctx.imageSmoothingEnabled = false;
// draw in the original 480x300 logical space, but on a 3x buffer: pixel-art rects stay crisp
// while fillText() now rasterises at full resolution → readable labels (the old canvas was
// nearest-neighbour upscaled, which is what smeared the text). Hit-testing stays in 480-space.
const SCALE = 3; ctx.scale(SCALE, SCALE);
const FONT = "ui-monospace,Menlo,Consolas,monospace";
// outlined label: a dark halo under bright text so names read over any desk/floor colour
function label(txt,x,y,col,size){
  ctx.font = (size||7)+"px "+FONT;
  ctx.fillStyle = "rgba(8,11,16,.9)";
  ctx.fillText(txt,x-0.4,y); ctx.fillText(txt,x+0.4,y); ctx.fillText(txt,x,y-0.4); ctx.fillText(txt,x,y+0.4);
  ctx.fillStyle = col; ctx.fillText(txt,x,y);
}

// ---- palette: warm oak / mahogany / neutral office (the pack's mood) ----
const P = {
  // wood-plank floor: three board tones + grain/seam/highlight for depth
  floorA:"#8f6e4d", floorB:"#846347", floorC:"#7a5b40", floorHi:"#a07e58",
  floorLine:"#6a5038", floorSeam:"#5d4530", floorGrain:"#7d5e42",
  // walls: painted face + molding + baseboard
  wall:"#39414f", wallSeam:"#333b47", wallTop:"#2a2f39", wallBase:"#4a5261", wallBaseHi:"#5a6474",
  oak:"#c89a67", oakDark:"#a87d4f", oakEdge:"#8a6238", mahog:"#7d4a37", mahogDark:"#68392a",
  screenOff:"#1c2430", screenOn:"#8ecbff", screenGlow:"#bfe3ff", metal:"#9aa5b1", metalDark:"#6b7480",
  plantPot:"#b0562f", plantGreen:"#4e9a4e", plantDark:"#3a7a3a", plantLite:"#63b563", paper:"#e8e4d8",
  skin:"#e8b98a", skin2:"#caa27a", nurseWhite:"#e9edf2", robot:"#7f9bb8", robotDark:"#5d768f",
  shadow:"rgba(0,0,0,.25)", red:"#e5534b", gold:"#e3b341", ink:"#20252d",
  sky:"#bfe0f5", skyLo:"#8fc3e8", cloud:"#eef6fc", chairBack:"#2f3742", rugA:"#5f4536", rugB:"#6d5140"
};
const DOMCOL = { uat:"#4e79c8", planning:"#7a58b8", comms:"#3f8f6a", ops:"#b8863b", observability:"#5a86a8", "?":"#777f88" };

const px = (x,y,w,h,c)=>{ ctx.fillStyle=c; ctx.fillRect(x|0,y|0,w,h); };
// brightness scale of a #rrggbb colour → richer 2-tone shading without hand-listing every shade
const shd = (hex,f)=>{ const n=parseInt(hex.slice(1),16); const cl=v=>Math.max(0,Math.min(255,v*f|0));
  return "#"+((1<<24)+(cl((n>>16)&255)<<16)+(cl((n>>8)&255)<<8)+cl(n&255)).toString(16).slice(1); };

// ---- props (procedural pixels, 32px grid spirit) ----
const WALL_H = 36;
function drawFloor(){
  const boards = [P.floorA, P.floorB, P.floorC];
  for(let ty=WALL_H, row=0; ty<300; ty+=16, row++){
    const off = (row%2) ? 32 : 0; // staggered planks, brick-laid
    for(let bx=-32; bx<480; bx+=64){
      const x = bx+off;
      px(x,ty,64,16, boards[hashHue("f"+x+"."+ty)%3]);
      px(x,ty,64,1,P.floorHi);                 // board top highlight
      px(x,ty+15,64,1,P.floorLine);            // board bottom shade
      px(x+9,ty+5,42,1,P.floorGrain); px(x+22,ty+10,28,1,P.floorGrain); // grain
      px(x,ty,1,16,P.floorSeam);               // vertical plank seam
    }
  }
  // ambient occlusion: floor darkens toward the wall
  const ao = ctx.createLinearGradient(0,WALL_H,0,WALL_H+22);
  ao.addColorStop(0,"rgba(0,0,0,.28)"); ao.addColorStop(1,"rgba(0,0,0,0)");
  ctx.fillStyle=ao; ctx.fillRect(0,WALL_H,480,22);
}
function drawWall(){
  px(0,0,480,WALL_H,P.wall);
  for(let x=60;x<480;x+=60) px(x,0,1,WALL_H-6,P.wallSeam);      // subtle panel lines
  px(0,0,480,3,P.wallTop);                                       // crown molding
  px(0,WALL_H-6,480,6,P.wallBase); px(0,WALL_H-6,480,1,P.wallBaseHi); px(0,WALL_H-1,480,1,"#5b4636"); // baseboard
  drawWindow(196,4,96,22);
  drawClock(146,16);
}
function drawWindow(x,y,w,h){
  px(x-2,y-2,w+4,h+4,"#5a4a3a"); px(x-2,y-2,w+4,1,"#6f5b46");    // frame
  const sky = ctx.createLinearGradient(0,y,0,y+h); sky.addColorStop(0,P.sky); sky.addColorStop(1,P.skyLo);
  ctx.fillStyle=sky; ctx.fillRect(x,y,w,h);
  px(x+10,y+5,14,3,P.cloud); px(x+16,y+3,10,3,P.cloud);          // clouds
  px(x+58,y+9,16,3,P.cloud); px(x+64,y+7,9,3,P.cloud);
  px(x+w/2|0,y,1,h,"#5a4a3a"); px(x,y+h/2|0,w,1,"#5a4a3a");      // mullions
  px(x-3,y+h+2,w+6,2,"#6f5b46");                                 // sill
}
function drawClock(x,y){
  px(x-1,y-1,14,14,"#2a2f39"); px(x,y,12,12,"#d9e0e8"); px(x,y,12,1,"#eef2f6"); // bezel + face
  px(x+5,y+2,2,4,P.ink); px(x+6,y+6,4,2,P.ink);                  // hands
}
function drawDesk(x,y,wood){ // 44x26 desk with monitor + chair, facing down
  // office chair (behind the worker): backrest + cushion, so an empty desk still reads as a seat
  px(x+15,y+26,14,8,shd(P.chairBack,1.2)); px(x+15,y+26,14,2,shd(P.chairBack,1.4));
  px(x+17,y+32,10,4,P.chairBack); px(x+21,y+35,2,4,P.metalDark);
  px(x+4,y+24,38,4,P.shadow);                              // desk cast shadow
  px(x,y+8,44,14,wood.a); px(x,y+8,44,2,shd(wood.a,1.14)); // top + highlight
  px(x,y+18,44,4,shd(wood.a,.82)); px(x,y+20,44,2,wood.b); // front lip shade
  px(x,y+8,44,1,wood.c);
  px(x+1,y+22,3,5,shd(wood.b,.85)); px(x+40,y+22,3,5,shd(wood.b,.85)); // legs
  px(x+13,y-3,18,12,P.ink); px(x+14,y-2,16,10,P.screenOff); // monitor bezel
  px(x+20,y+9,4,3,P.metalDark); px(x+18,y+12,8,1,P.metalDark); // monitor stand
  px(x+32,y+11,9,2,P.paper); px(x+32,y+11,9,1,"#d8d4c8");  // papers on desk
  px(x+4,y+12,7,4,"#3b3f46"); px(x+4,y+11,7,1,"#4a4f57");  // keyboard
  px(x+5,y+11,5,1,"#2c3037");                              // keyboard keys hint
  px(x+34,y+6,3,4,P.metal); px(x+34,y+6,3,1,"#c2ccd6"); px(x+35,y+9,4,1,shd(P.metal,.7)); // coffee mug
}
function monitorOn(x,y,on){
  px(x+14,y-2,16,10, on?P.screenOn:P.screenOff);
  if(on){
    px(x+16,y,12,1,P.screenGlow); px(x+16,y+2,13,1,P.screenGlow);
    px(x+16,y+4,9,1,P.screenGlow); px(x+16,y+6,11,1,shd(P.screenOn,1.05));
    px(x+14,y-2,16,1,"#cfe9ff");                           // top scanline
  }
}
function drawPlant(x,y){ px(x+2,y+14,10,3,P.shadow); px(x+3,y+8,8,7,P.plantPot); px(x+3,y+8,8,1,"#c96a3e"); px(x+3,y+8,1,7,shd(P.plantPot,.8));
  px(x+5,y+1,4,7,P.plantGreen); px(x+2,y+3,4,5,P.plantDark); px(x+8,y+2,4,6,P.plantDark);
  px(x+6,y,2,4,P.plantLite); px(x+3,y+3,2,2,P.plantLite); px(x+9,y+3,2,2,P.plantLite); } // fronds catch light
function drawCooler(x,y){ px(x+1,y+18,12,3,P.shadow); px(x+2,y+6,10,14,P.metal); px(x+2,y+6,2,14,shd(P.metal,1.15)); px(x+10,y+6,2,14,shd(P.metal,.78)); px(x+2,y+6,10,2,P.metalDark);
  px(x+4,y,6,8,"#bfe3ff"); px(x+4,y,6,1,"#dff1ff"); px(x+4,y,1,8,"#8ecbff"); // bottle sheen
  px(x+5,y+12,4,3,P.ink); px(x+5,y+15,4,1,shd(P.metal,.6)); }
function drawServerRack(x,y){ px(x+1,y+26,22,3,P.shadow); px(x,y,24,28,"#2b303a"); px(x,y,2,28,"#343b46"); px(x,y,24,2,"#3a4150");
  for(let i=0;i<4;i++){ px(x+2,y+4+i*6,20,4,"#232833"); px(x+2,y+4+i*6,20,1,"#2c333d");
    const blink = (i%2) ? ((t>>4)&1?"#4ec96a":"#2f7a48") : "#e3b341"; // top-of-loop t; lights pulse
    px(x+18,y+5+i*6,2,2,blink); px(x+3,y+5+i*6,7,1,"#39404d"); px(x+12,y+5+i*6,3,1,"#39404d"); } }
function drawHumanDesk(x,y){ // mahogany boss desk, faces left
  px(x+2,y+26,48,4,P.shadow);
  px(x,y+6,48,18,P.mahog); px(x,y+22,48,3,P.mahogDark); px(x,y+6,48,1,"#94604a");
  px(x+2,y+24,4,6,P.mahogDark); px(x+42,y+24,4,6,P.mahogDark);
  px(x+6,y-3,18,12,P.ink); px(x+7,y-2,16,10,P.screenOff); px(x+13,y+9,4,2,P.metalDark);
  px(x+30,y+9,10,3,P.paper); px(x+30,y+8,10,1,"#d8d4c8");
}
function drawMedBay(x,y){ px(x,y,30,20,"#e9edf2"); px(x,y,30,2,"#c9d2dc"); px(x+12,y+6,6,2,P.red); px(x+14,y+4,2,6,P.red);
  px(x+2,y+22,26,3,P.shadow); }
function drawRug(x,y,w,h,a,b){ const rA=a||P.rugA, rB=b||P.rugB;
  px(x+2,y+3,w,h,P.shadow);                                     // soft drop shadow under the rug
  px(x,y,w,h,rA); px(x,y,w,1,shd(rA,1.25));
  px(x+2,y+2,w-4,h-4,rB); px(x+5,y+5,w-10,h-10,rA);
  px(x+7,y+7,w-14,1,shd(rB,1.2)); px(x+7,y+h-8,w-14,1,shd(rB,1.2)); } // woven border lines
function drawCouch(x,y,seats){ // fabric couch facing down
  const W = 10+seats*18, base="#46688f";
  px(x+2,y+16,W-2,3,P.shadow);
  px(x,y,W,7,base); px(x,y,W,1,shd(base,1.28));                 // back + top highlight
  px(x+3,y+6,W-6,7,shd(base,.82));                              // seat cushions (in shade)
  for(let i=1;i<seats;i++) px(x+3+i*18,y+6,1,7,base);           // cushion seams
  px(x+4,y+7,W-8,1,shd(base,.66));                              // cushion crease
  px(x,y+13,W,3,shd(base,.6));                                  // skirt
  px(x,y+2,4,13,base); px(x,y+2,1,13,shd(base,1.25));           // left armrest + rim light
  px(x+W-4,y+2,4,13,base); px(x+W-1,y+2,1,13,shd(base,.7));     // right armrest + shade
}
function drawCoffeeTable(x,y){ px(x+2,y+10,26,3,P.shadow); px(x,y,30,10,P.oak); px(x,y+8,30,2,P.oakDark); px(x,y,30,1,"#d8ab77");
  px(x+2,y+10,2,3,P.oakDark); px(x+26,y+10,2,3,P.oakDark);
  px(x+5,y+3,4,3,P.red); px(x+19,y+3,6,4,P.paper); px(x+19,y+3,6,1,"#d8d4c8"); } // mug + magazine
function drawTv(x,y){ px(x+3,y+18,22,3,P.shadow); px(x+10,y+13,8,5,"#2b303a"); px(x,y,28,14,P.ink); px(x+1,y+1,26,12,"#22303e");
  px(x+4,y+3,10,2,"#3f66ad"); px(x+4,y+7,16,1,"#39506e"); px(x+16,y+4,7,4,"#2e4a37"); }
// a little dog napping on the rug — tail wags, ears perk. Pure charm; cites no state.
function drawPet(x,y,t){ const body="#8a5a34", dk=shd(body,.7), hi=shd(body,1.22), wag=(t>>4)&1;
  px(x+2,y+8,11,2,P.shadow);                                          // ground shadow
  px(x, y+3+(wag?0:2), 3, 2, body); px(x, y+3+(wag?0:2), 3, 1, hi);   // wagging tail (left)
  px(x+2,y+3,8,5,body); px(x+2,y+3,8,1,hi); px(x+8,y+4,1,4,dk);       // body + side shade
  px(x+8,y+1,4,4,body); px(x+8,y+1,4,1,hi);                           // head (right, facing the room)
  px(x+8,y,1,2,dk); px(x+11,y,1,2,dk);                                // ears
  px(x+11,y+2,2,2,body); px(x+12,y+3,1,1,P.ink);                      // snout + nose
  px(x+9,y+2,1,1,P.ink);                                             // eye
  px(x+3,y+8,2,2,dk); px(x+6,y+8,2,2,dk); }                           // front paws
function drawCushion(x,y){ const c="#5a6d8f"; px(x+1,y+4,12,2,P.shadow); px(x,y,12,4,c);
  px(x,y,12,1,shd(c,1.25)); px(x,y+3,12,1,shd(c,.7)); }               // floor pouf for rug-sitters

// ---- characters: 10x14 pixel folk, 2-frame walk, typing arms, 2-tone shading ----
let bubbleRects = []; // bubbles drawn in this frame, so the next one can step aside
function drawWorker(w, t){
  const {x,y} = w.pos, c = w.color, f = (t>>3)&1;
  const cHi = shd(c,1.2), cLo = shd(c,.72), skLo = shd(w.skin,.8);
  const breathe = (!w.walking && !w.typing && ((t>>5)&1)) ? 1 : 0; // subtle idle bob
  const by = y + breathe;
  px(x,y+14,10,2,P.shadow); px(x+1,y+13,8,1,"rgba(0,0,0,.18)");             // grounded soft shadow
  const step = w.walking ? (f?1:-1) : 0;
  if (w.chilling && !w.walking){ px(x+2,by+11,2,2,P.ink); px(x+6,by+11,2,2,P.ink); } // seated: legs tucked
  else { px(x+2,by+10,2,3,P.ink); px(x+6,by+10+ (w.walking?step:0),2,3,P.ink); }     // legs
  px(x+1,by+4,8,7,c);                                                       // body
  px(x+1,by+4,8,1,cHi);                                                     // shoulder highlight
  px(x+7,by+5,1,6,cLo); px(x+1,by+10,7,1,cLo);                             // right/bottom shade
  if (w.typing && ((t>>2)&1)) { px(x,by+6,2,2,w.skin); px(x+8,by+5,2,2,w.skin); } // typing hands
  else { px(x,by+5,1,4,c); px(x+9,by+5,1,4,cLo); }                          // arms at sides
  px(x+2,by,6,5,w.skin); px(x+7,by+1,1,4,skLo); px(x+2,by+4,6,1,skLo);      // head + jaw/side shade
  px(x+3,by+1,1,1,P.ink); px(x+6,by+1,1,1,P.ink);                           // eyes (down-facing)
  px(x+2,by-1,6,2,w.hair); px(x+2,by+1,1,2,w.hair); px(x+7,by+1,1,2,w.hair);// hair
  px(x+2,by-1,6,1,shd(w.hair,1.35));                                        // hair sheen
  if (w.robot){ px(x+2,by,6,5,P.robot); px(x+2,by,6,1,shd(P.robot,1.2)); px(x+3,by+1,1,1,"#dff1ff"); px(x+6,by+1,1,1,"#dff1ff"); px(x+4,by-3,2,3,P.robotDark); px(x+4,by-3,2,1,P.gold); } // antenna tip
  if (w.kind==="nurse"){ px(x+1,by+4,8,7,P.nurseWhite); px(x+1,by+4,8,1,"#f6f9fc"); px(x+7,by+5,1,6,shd(P.nurseWhite,.86)); px(x+4,by+5,2,2,P.red); px(x+4,by-1,6,1,P.red); } // cap cross
  if (w.carry){ px(x+3,by+7,5,3,P.paper); px(x+3,by+7,5,1,"#d8d4c8"); }
  const say = (w.exhausted && !w.walking) ? "zZ" : (w.distress ? "!" : (t < w.bubbleUntil ? w.bubble : ""));
  if (say){ const bw = 5+say.length*4.6;
    // two neighbours speaking at once: the later bubble moves up until it covers no earlier one
    let by2 = y-11;
    while (bubbleRects.some(r => x-2 < r.x+r.w+2 && r.x < x-2+bw+2 && by2 < r.y+11 && r.y < by2+11) && by2 > 0) by2 -= 11;
    bubbleRects.push({x:x-2, y:by2, w:bw});
    px(x-2,by2,bw,10,"rgba(14,18,24,.9)"); px(x-2,by2,bw,1,"rgba(90,100,115,.7)");    // bubble + rim
    if (by2 === y-11) px(x+2,y-1,3,2,"rgba(14,18,24,.9)");                            // little tail
    label(say, x+1, by2+8, say==="!" ? "#ff8078" : (say==="zZ" ? "#a8d8ff" : "#fff"), 8); }
}

// ---- layout: desks per cell, fixed corners; chill zone bottom-right ----
// A top row was added 2026-08-01: the organism grew past eight cells (cell-smith, spool-janitor),
// and the boot loop below used to seat only SLOTS.length of them — the rest were silently absent
// from the office, including the cell that forges the others. Silence is the one thing this room is
// not allowed to do (the honesty rule at the top of this file).
const SLOTS = [[64,32],[168,32],[272,32],[64,96],[168,96],[272,96],[64,168],[168,168],[272,168],[64,240],[168,240]];
const HUMAN = {x:392, y:150}; const MED = {x:16, y:52}; const COOLER = {x:440, y:40}; const RACK = {x:380, y:26};
const CHILL = {x:296, y:224, w:172, h:70};
const COUCH1 = {x:302, y:236, seats:3}, COUCH2 = {x:398, y:236, seats:3}, CTABLE = {x:352, y:268}, TV = {x:306, y:271};
const SEATS = []; // every worker gets a seat — nobody is left grinding out of furniture shortage
for (const c of [COUCH1, COUCH2]) for (let i=0;i<c.seats;i++) SEATS.push({x:c.x+8+i*18, y:c.y+1, busy:null});
const IDLE_MS = 90000; // no logged event for 90s = the cell is measurably idle → couch
// chill-zone small talk (plain text — the canvas label font has no emoji). Cosmetic banter only.
const CHATTER = ["zZ","coffee?","quiet today","seen the deploy?","$/task went down","who ate the tokens?","waiting for a task","tests ok","mitosis again","where is the doctor?","0 in the queue","chill…"];
const REPLY = ["yep","heh","+","tell me about it","lovely","cheap though","soon","no way","ok","mhm"];
const workers = new Map(); let nurse = null, human = null, floats = [], papersDelivered = 0, t = 0;

function hashHue(s){ let h=0; for(const ch of s) h=(h*31+ch.charCodeAt(0))>>>0; return h; }
function mkWorker(cell, domain, slot){
  const home = {x:SLOTS[slot][0]+17, y:SLOTS[slot][1]+4};
  const hairC = ["#3b2a1c","#171717","#6e4a24","#8a8378"][hashHue(cell)%4];
  return { cell, slot, color: DOMCOL[domain]||DOMCOL["?"], skin:(hashHue(cell)%3)?P.skin:P.skin2, hair:hairC,
    pos:{...home}, home, target:null, after:null, walking:false, typing:0, monitorUntil:0,
    carry:false, robot:false, bubble:"", bubbleUntil:0, kind:"worker",
    lastEventAt: Date.now(), chilling:false, seat:null,
    inbox:0, dead:0, exhausted:false, distress:false };
}
// the human (operator) — a movable figure, not a cell; rests in the chill zone when nothing needs them.
human = { kind:"human", color:"#54606e", skin:P.skin, hair:"#3b2a1c",
  pos:{x:HUMAN.x+52, y:HUMAN.y+8}, home:{x:HUMAN.x+52, y:HUMAN.y+8}, target:null, after:null,
  walking:false, typing:0, carry:false, robot:false, bubble:"", bubbleUntil:0,
  chilling:false, seat:null, floor:false, exhausted:false, distress:false, lastEventAt:Date.now() };

// ---- chill zone: MEASURED idleness, not decoration ----
function goChill(w){
  let seat = SEATS.find(s=>!s.busy);
  if(!seat){ // couches (and any existing floor cushions) full → lay a NEW cushion on the rug: unbounded
    const fi = SEATS.filter(s=>s.floor).length, perRow = 8;
    seat = { x: CHILL.x+14 + (fi%perRow)*19, y: 255 + Math.floor(fi/perRow)*15, busy:null, floor:true };
    SEATS.push(seat);
  }
  seat.busy = w.cell; w.seat = seat; w.floor = !!seat.floor;
  w.target = {x:seat.x, y:seat.y};
  w.after = ()=>{ w.chilling = true; };
}
function leaveChill(w){
  if (w.seat){ w.seat.busy = null; if (w.seat.floor){ const i = SEATS.indexOf(w.seat); if(i>=0) SEATS.splice(i,1); } w.seat = null; }
  w.chilling = false; w.floor = false;
}
// place a worker in the chill zone INSTANTLY (no walk) — used on load so F5 opens already-settled.
function snapChill(w){ goChill(w); if (w.seat){ w.pos = {...w.target}; w.target = null; w.after = null; w.chilling = true; w.floor = !!w.seat.floor; } }

// reconcile with REAL cell state (spool depth, dead letters, budget, last status).
// The scene never invents: everything drawn here cites a measured number.
function applyState(st){
  const now = Date.now();
  if (typeof st.openNeedsHuman === "number") papersDelivered = st.openNeedsHuman; // the boss's pile is REAL
  for (const c of st.cells){
    const w = workers.get(c.cell); if(!w) continue;
    w.inbox = c.depth ?? 0;
    w.dead = c.dead ?? 0;
    if (c.budget && c.budget.limit > 0) w.exhausted = c.budget.spent >= c.budget.limit - 0.005; // anabiosis
    if (c.lastStatus === "failed" || c.lastStatus === "needs_human") w.distress = true;
    if (c.lastStatus === "ok") w.distress = false;
    if (c.lastEventAgoMs !== null){
      const at = now - c.lastEventAgoMs;
      if (at > w.lastEventAt) w.lastEventAt = at;
      if (c.lastEventAgoMs < 60000) w.monitorUntil = Math.max(w.monitorUntil, t+60); // recently worked = screen still on
    }
  }
}

// ---- obstacle map: figures route AROUND furniture, not through it (BFS on a coarse grid) ----
const OBSTACLES = [
  ...SLOTS.map(s=>({x:s[0], y:s[1]+6, w:44, h:24})),                 // desks (body + chair)
  {x:COUCH1.x, y:COUCH1.y, w:10+COUCH1.seats*18, h:16},
  {x:COUCH2.x, y:COUCH2.y, w:10+COUCH2.seats*18, h:16},
  {x:CTABLE.x, y:CTABLE.y, w:30, h:10}, {x:TV.x, y:TV.y, w:28, h:14},
  {x:MED.x, y:MED.y, w:30, h:20}, {x:COOLER.x, y:COOLER.y+4, w:14, h:18},
  {x:RACK.x, y:RACK.y, w:24, h:28}, {x:HUMAN.x-4, y:HUMAN.y, w:60, h:32},
  {x:20,y:18,w:14,h:18}, {x:340,y:18,w:14,h:18}, {x:452,y:240,w:14,h:18}, // plants
];
const GS = 8, GW = Math.ceil(480/GS), GH = Math.ceil(300/GS);
const BLOCKED = new Uint8Array(GW*GH);
for (let gy=0; gy<GH; gy++) for (let gx=0; gx<GW; gx++){
  const cx = gx*GS+GS/2, cy = gy*GS+GS/2;
  let b = cx<10 || cx>470 || cy<40 || cy>296;                        // room bounds
  if (!b) for (const o of OBSTACLES){ if (cx>=o.x-2 && cx<=o.x+o.w+2 && cy>=o.y-2 && cy<=o.y+o.h+2){ b=true; break; } }
  BLOCKED[gy*GW+gx] = b ? 1 : 0;
}
const cellOf = (x,y)=>[Math.max(0,Math.min(GW-1,Math.round((x-GS/2)/GS))), Math.max(0,Math.min(GH-1,Math.round((y-GS/2)/GS)))];
function findPath(from, to){
  const [sx,sy] = cellOf(from.x,from.y), [tx,ty] = cellOf(to.x,to.y);
  const si = sy*GW+sx, ti = ty*GW+tx; if (si===ti) return [];
  const prev = new Int32Array(GW*GH).fill(-1), seen = new Uint8Array(GW*GH);
  const q = [si]; seen[si]=1; let head=0;
  while (head<q.length){
    const cur = q[head++]; if (cur===ti) break;
    const cgx = cur%GW, cgy = (cur/GW)|0;
    for (const [dx,dy] of [[1,0],[-1,0],[0,1],[0,-1]]){
      const nx=cgx+dx, ny=cgy+dy; if (nx<0||ny<0||nx>=GW||ny>=GH) continue;
      const ni = ny*GW+nx; if (seen[ni]) continue;
      if (BLOCKED[ni] && ni!==ti) continue;                          // start seeded + goal exempt = reachable
      seen[ni]=1; prev[ni]=cur; q.push(ni);
    }
  }
  if (!seen[ti]) return [];                                          // no route → caller falls back to a straight line
  const path = []; for (let c=ti; c!==si && c!==-1; c=prev[c]){ const gx=c%GW, gy=(c/GW)|0; path.push({x:(gx*GS+GS/2)|0, y:(gy*GS+GS/2)|0}); }
  return path.reverse();
}
function stepTowards(w){
  const T = w.target; if(!T){ w.walking=false; return; }
  if (w.pathTo !== T){ w.path = findPath(w.pos, T); w.pathTo = T; }  // (re)plan only when the target changes
  while (w.path && w.path.length && w.pos.x===w.path[0].x && w.pos.y===w.path[0].y) w.path.shift();
  const wp = (w.path && w.path.length) ? w.path[0] : T;              // aim at the next waypoint, then the exact target
  if (w.pos.x !== wp.x){ w.pos.x += Math.sign(wp.x-w.pos.x); w.walking = true; }
  else if (w.pos.y !== wp.y){ w.pos.y += Math.sign(wp.y-w.pos.y); w.walking = true; }
  else { w.target = null; w.path = null; w.pathTo = null; w.walking = false; const fn = w.after; w.after = null; if (fn) fn(); }
}

function float(x,y,text,color){ floats.push({x,y,text,color,ttl:90}); }

// ---- event → scene (the honesty rule lives here) ----
// the doctor's rounds: on a sweep she visits EVERY worker's desk in turn, checks, moves on
function nurseRounds(){
  if (!nurse || nurse.onRounds) return;
  if (nurse.chilling || nurse.seat) leaveChill(nurse); // a sick cell pulls the nurse off the couch
  nurse.onRounds = true;
  float(MED.x+14, MED.y-6, "+ sweep", "#8ecbff");
  const stops = [...workers.values()].filter(v=>v.kind==="worker").sort((a,b)=>a.slot-b.slot);
  let i = 0;
  const next = ()=>{
    if (i >= stops.length){ nurse.target = {...nurse.home}; nurse.after = ()=>{ nurse.onRounds = false; }; return; }
    const v = stops[i]; i++;
    nurse.target = {x:v.pos.x-12, y:v.pos.y}; // wherever the agent IS — desk or couch
    nurse.after = ()=>{ nurse.bubble="+"; nurse.bubbleUntil=t+70; v.bubble="ok"; v.bubbleUntil=t+70; setTimeout(next, 900); };
  };
  next();
}

function onEvent(e){
  const w = workers.get(e.cell);
  if (e.cell === "nurse") nurseRounds();
  if (!w) return;
  w.lastEventAt = Date.now();
  // a "view" ping (someone opened this cell's page) = screen on, perk up at the desk, but NOT "work"
  if (e.step === "view"){ w.monitorUntil = t+150; if (w.chilling||w.seat){ leaveChill(w); w.target = {...w.home}; } return; }
  const work = ()=>{
    w.typing = 1; w.typingUntil = t+120; w.monitorUntil = t+150; w.robot = !!e.replayed;
    if (e.step){ w.bubble = (e.executor==="ai"||e.executor==="shadow") ? "ai: "+e.step : e.step; w.bubbleUntil = t+140; } // say what it's doing
    const desk = SLOTS[w.slot];
    if (e.costUsd) float(desk[0]+22, desk[1]-8, "-$"+e.costUsd.toFixed(2), P.gold);
    else if (e.executor==="ai" || e.executor==="shadow") float(desk[0]+22, desk[1]-8, "ai: "+e.step, "#8ecbff");
    else float(desk[0]+22, desk[1]-8, e.step, "#9aa5b1");
    if (e.status === "failed"){ w.distress=true; float(desk[0]+22, desk[1]-16, "failed", P.red); }
    if (e.status === "ok"){ w.distress=false; }
    if (e.status === "needs_human"){
      w.carry = true;
      w.target = {x:HUMAN.x-14, y:HUMAN.y+6};
      w.after = ()=>{ w.carry=false; papersDelivered++; float(HUMAN.x+10, HUMAN.y-10, "-> needs human", P.gold);
        w.target = {...w.home}; };
    }
  };
  if (w.chilling || w.seat){ leaveChill(w); w.bubble=""; w.target = {...w.home}; w.after = work; } // back to the desk first
  else work();
}

// ---- boot: roster from /state.json, stream from /events ----
fetch("roster.json").then(r=>r.json()).then(st=>{
  const cells = st.cells;
  // nurse works from the med corner, not a desk — it does not consume a slot
  const seated = cells.filter(c=>c.cell!=="nurse").slice(0, SLOTS.length).map(c=>c.cell);
  const unseated = cells.filter(c=>c.cell!=="nurse" && !seated.includes(c.cell)).map(c=>c.cell);
  if (unseated.length) window.__officeUnseated = unseated; // surfaced in the status line, never hidden
  let slot = 0;
  cells.forEach((c)=>{
    const i = c.cell === "nurse" ? 0 : slot;
    if (c.cell !== "nurse" && !seated.includes(c.cell)) return; // no desk left — reported, not dropped
    if (c.cell !== "nurse") slot++;
    if (c.cell === "nurse"){ nurse = mkWorker(c.cell, c.domain, i); nurse.kind="nurse"; nurse.home={x:MED.x+10,y:MED.y+24}; nurse.pos={...nurse.home}; workers.set(c.cell, nurse); }
    else {
      const w = mkWorker(c.cell, c.domain||"?", i);
      // measured idleness from the roster: no logged event, or an old one → start on the couch
      w.lastEventAt = c.lastEventAgoMs === null ? 0 : Date.now() - c.lastEventAgoMs;
      workers.set(c.cell, w);
    }
  });
  applyState(st);
  // on load, put already-idle folk straight into the chill zone — no walk-in from the desk on F5
  const sick0 = [...workers.values()].some(w=>w.kind==="worker" && (w.distress||w.exhausted||(w.dead||0)>0));
  for (const w of workers.values()) if (w.kind==="worker" && Date.now()-w.lastEventAt > IDLE_MS) snapChill(w);
  if (nurse && !sick0) snapChill(nurse);
  if (human && papersDelivered===0) snapChill(human);
  const sub = ()=>{
    const tot = [...workers.values()].reduce((a,w)=>({q:a.q+(w.inbox||0), d:a.d+(w.dead||0)}),{q:0,d:0});
    const missing = window.__officeUnseated || [];
    document.getElementById("sub").textContent = "cells: " + cells.map(c=>c.cell).join(" · ")
      + "  —  queued " + tot.q + " · dead " + tot.d + " · live off the same event log as the boring page"
      + (missing.length ? "  —  ⚠️ no desk for: " + missing.join(", ") + " (add a slot in SLOTS)" : "");
  };
  sub();
  setInterval(()=>fetch("roster.json").then(r=>r.json()).then(x=>{ applyState(x); sub(); }).catch(()=>{}), 5000);
  const es = new EventSource("events");
  es.onmessage = m => { try { onEvent(JSON.parse(m.data)); } catch{} };
  es.onerror = () => { document.getElementById("sub").textContent = "reconnecting…"; };
});

// idle life: measurably-idle workers head for the couch; seated ones daydream (cosmetic).
// The occasional coffee run stays for the not-yet-idle (also cosmetic, never work).
setInterval(()=>{
  const now = Date.now();
  for (const w of workers.values()){
    if (w.kind!=="worker" || w.target || w.typing || w.exhausted) continue;
    if (!w.chilling && !w.seat && now - w.lastEventAt > IDLE_MS) goChill(w);
  }
  // nurse rests while the organism is healthy; snaps to rounds the moment a cell is sick
  const sick = [...workers.values()].some(w=>w.kind==="worker" && (w.distress||w.exhausted||(w.dead||0)>0));
  if (nurse && !nurse.onRounds && !nurse.target && !nurse.walking){
    if (sick && (nurse.chilling||nurse.seat)){ leaveChill(nurse); nurse.target={...nurse.home}; nurse.after=()=>nurseRounds(); }
    else if (!sick && !nurse.chilling && !nurse.seat) goChill(nurse);
  }
  // the human rests while no cell needs attention (no open needs_human), else back to the desk
  if (human && !human.target && !human.walking){
    if (papersDelivered>0 && (human.chilling||human.seat)){ leaveChill(human); human.bubble=""; human.target={...human.home}; }
    else if (papersDelivered===0 && !human.chilling && !human.seat) goChill(human);
  }
  // small talk: idle folk in the chill zone (workers, nurse, and the human) swap little lines
  const chillers=[...workers.values(), ...(human&&human.chilling?[human]:[])].filter(w=>w.chilling && !w.walking && t>=w.bubbleUntil);
  if (chillers.length && Math.random()<0.55){
    const w = chillers[(Math.random()*chillers.length)|0];
    w.bubble = CHATTER[(Math.random()*CHATTER.length)|0]; w.bubbleUntil = t+150;
    const others = chillers.filter(o=>o!==w);
    if (others.length && Math.random()<0.5){ // a neighbour answers a beat later — feels like a chat
      const r = others[(Math.random()*others.length)|0];
      setTimeout(()=>{ if(r.chilling && !r.walking){ r.bubble = REPLY[(Math.random()*REPLY.length)|0]; r.bubbleUntil = t+150; } }, 700);
    }
  }
  const list=[...workers.values()].filter(w=>!w.target && !w.typing && !w.chilling && w.kind==="worker");
  if(list.length && Math.random()<0.15){
    const w = list[(Math.random()*list.length)|0];
    w.target={x:COOLER.x-8,y:COOLER.y+14}; w.after=()=>{ w.bubble="c("; w.bubbleUntil=t+120; setTimeout(()=>{ if(!w.chilling) w.target={...w.home}; },1800); };
  }
},3000);

// any cell is one click away: canvas hit-test → its status window on the escalation organ
const INBOX_URL = "${inboxUrl}";
const BACK_URL = "${back.replace(/\/$/, "")}/";
cv.style.cursor = "pointer";
cv.addEventListener("click", (ev)=>{
  const r = cv.getBoundingClientRect();
  const cx = (ev.clientX - r.left) * (480 / r.width), cy = (ev.clientY - r.top) * (300 / r.height);
  for (const w of workers.values()){
    const d = SLOTS[w.slot];
    const inDesk = w.kind !== "nurse" && cx >= d[0]-2 && cx <= d[0]+46 && cy >= d[1]-6 && cy <= d[1]+38;
    const inBody = cx >= w.pos.x-4 && cx <= w.pos.x+14 && cy >= w.pos.y-10 && cy <= w.pos.y+18;
    const inMed = w.kind === "nurse" && cx >= MED.x && cx <= MED.x+30 && cy >= MED.y && cy <= MED.y+40;
    // A desk used to open that cell's own window in the inbox. That page is gone in v3 — one cell,
    // one workflow, one page — so a click goes to the console, which is where per-cell state lives now.
    // A link to a page nobody serves is the "two tabs pointed at dead ports for a week" bug again.
    if (inDesk || inBody || inMed){ window.open(BACK_URL + "?cell=" + encodeURIComponent(w.cell), "_blank"); return; }
  }
  if (cx >= HUMAN.x && cx <= HUMAN.x+60 && cy >= HUMAN.y-6 && cy <= HUMAN.y+42){ window.open(INBOX_URL + "/", "_blank"); return; }
});

function frame(){
  bubbleRects = [];
  t++;
  px(0,0,480,300,"#0a0d12"); drawFloor(); drawWall();
  // area rug under the working desks — anchors the layout, breaks the empty floor
  drawRug(40,84,300,196,"#3a4657","#434f61");
  drawServerRack(RACK.x,RACK.y); drawCooler(COOLER.x,COOLER.y); drawMedBay(MED.x,MED.y);
  drawPlant(20,18); drawPlant(340,18);
  // chill zone: rug, TV, two couches, coffee table, plant
  drawRug(CHILL.x,CHILL.y,CHILL.w,CHILL.h);
  drawTv(TV.x,TV.y);
  drawCouch(COUCH1.x,COUCH1.y,COUCH1.seats); drawCouch(COUCH2.x,COUCH2.y,COUCH2.seats);
  drawCoffeeTable(CTABLE.x,CTABLE.y); drawPlant(452,240); drawPet(418,272,t);
  drawHumanDesk(HUMAN.x,HUMAN.y);
  // the human (operator): at the escalation desk when a pile needs them, else resting in the chill zone
  if (human){
    stepTowards(human);
    if (papersDelivered>0){ human.bubble = "!"+papersDelivered; human.bubbleUntil = t+2; }
    if (human.floor && human.chilling && !human.walking) drawCushion(human.pos.x-1, human.pos.y+9);
    drawWorker(human, t);
  }
  for (const w of workers.values()){
    const d = SLOTS[w.slot];
    if (w.kind !== "nurse") {
      drawDesk(d[0],d[1], (w.slot%2)?{a:P.mahog,b:P.mahogDark,c:"#94604a"}:{a:P.oak,b:P.oakDark,c:"#d8ab77"});
      monitorOn(d[0],d[1], t<w.monitorUntil && !w.exhausted);
      // REAL inbox: one sheet per queued envelope (cap 6, then a count)
      const stack = Math.min(w.inbox||0, 6);
      for(let i=0;i<stack;i++){ px(d[0]+33,d[1]+6-i*2,8,2,P.paper); px(d[0]+33,d[1]+6-i*2,8,1,"#d8d4c8"); }
      if ((w.inbox||0)>6){ label("x"+w.inbox, d[0]+33, d[1]-4, "#dbe3ea", 7); }
      // dead letters: crumpled red wads by the desk leg — a real deadCount, not a mood
      for(let i=0;i<Math.min(w.dead||0,3);i++){ px(d[0]+46+i*5,d[1]+24,3,3,P.red); px(d[0]+47+i*5,d[1]+23,1,1,"#f0968f"); }
      if ((w.dead||0)>3){ label("x"+w.dead, d[0]+46, d[1]+20, "#ff8078", 7); }
    }
    if (w.typing && t>w.typingUntil) w.typing = 0;
    stepTowards(w);
    if (w.floor && w.chilling && !w.walking) drawCushion(w.pos.x-1, w.pos.y+9); // rug-sitters get a pouf
    drawWorker(w, t);
  }
  // ---- lighting pass: cool screen glow pools on live desks, then a warm room vignette ----
  ctx.globalCompositeOperation = "lighter";
  for (const w of workers.values()){
    if (w.kind==="nurse" || !(t<w.monitorUntil) || w.exhausted) continue;
    const d = SLOTS[w.slot], gx = d[0]+22, gy = d[1]+2;
    const g = ctx.createRadialGradient(gx,gy,2, gx,gy,30);
    g.addColorStop(0,"rgba(142,203,255,.16)"); g.addColorStop(1,"rgba(142,203,255,0)");
    ctx.fillStyle=g; ctx.fillRect(gx-30,gy-30,60,60);
  }
  ctx.globalCompositeOperation = "source-over";
  const vig = ctx.createRadialGradient(240,150,120, 240,150,320);
  vig.addColorStop(0,"rgba(0,0,0,0)"); vig.addColorStop(1,"rgba(0,0,0,.34)");
  ctx.fillStyle=vig; ctx.fillRect(0,0,480,300);
  // warm ceiling wash from the top, sells "interior light"
  const warm = ctx.createLinearGradient(0,0,0,90);
  warm.addColorStop(0,"rgba(255,214,150,.05)"); warm.addColorStop(1,"rgba(255,214,150,0)");
  ctx.fillStyle=warm; ctx.fillRect(0,0,480,90);

  // name tags render ON TOP of the lighting pass so they stay full-contrast at the dim edges
  for (const w of workers.values()){
    const d = SLOTS[w.slot];
    if (w.kind==="nurse") label(w.cell, MED.x+2, MED.y+34, "#eef3f8", 7);
    else label(w.cell.slice(0,16), d[0]-1, d[1]+37, "#eef3f8", 7);
  }
  label("chill zone", CHILL.x+110, CHILL.y+66, "#c9d2db", 7);
  label("human · escalations", HUMAN.x-6, HUMAN.y+40, "#e3ebf2", 7);

  for (const f of floats){ f.ttl--; f.y-=0.25; label(f.text, f.x-f.text.length*2.4, f.y, f.color, 8); }
  floats = floats.filter(f=>f.ttl>0);
  requestAnimationFrame(frame);
}
frame();
</script></body></html>`;
}
