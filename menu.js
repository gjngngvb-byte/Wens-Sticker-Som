const themeButton=document.getElementById('themeToggle');
const themeOptions=['system','light','dark'];
function applyTheme(theme){
 const value=themeOptions.includes(theme)?theme:'system';
 document.documentElement.dataset.theme=value;
 const icon=value==='system'?'◐':value==='light'?'☀':'☾';
 const label=value==='system'?'Sistema':value==='light'?'Claro':'Escuro';
 if(themeButton){themeButton.textContent=icon;themeButton.title='Tema: '+label;themeButton.setAttribute('aria-label','Tema: '+label);}
 try{localStorage.setItem('stickersom-theme',value);}catch{}
}
let savedTheme='system';try{savedTheme=localStorage.getItem('stickersom-theme')||'system';}catch{}
applyTheme(savedTheme);
themeButton?.addEventListener('click',()=>{
 const current=themeOptions.indexOf(document.documentElement.dataset.theme||'system');
 applyTheme(themeOptions[(current+1)%themeOptions.length]);
});
const drawer=document.getElementById('sideDrawer'),backdrop=document.getElementById('drawerBackdrop');
function closeMenu(){drawer?.classList.remove('open');drawer?.setAttribute('aria-hidden','true');if(backdrop)backdrop.hidden=true;}
document.getElementById('menuOpen')?.addEventListener('click',()=>{drawer.classList.add('open');drawer.setAttribute('aria-hidden','false');backdrop.hidden=false;loadDrawerFeatured();});
backdrop?.addEventListener('click',closeMenu);
let drawerTouchX=0,drawerTouchY=0;
drawer?.addEventListener('touchstart',e=>{const t=e.changedTouches[0];drawerTouchX=t.clientX;drawerTouchY=t.clientY;},{passive:true});
drawer?.addEventListener('touchend',e=>{const t=e.changedTouches[0],dx=t.clientX-drawerTouchX,dy=t.clientY-drawerTouchY;if(dx < -65 && Math.abs(dx)>Math.abs(dy)*1.25)closeMenu();},{passive:true});
async function loadDrawerFeatured(){
 const link=document.getElementById('drawerFeatured');
 if(!link)return;
 try{
  const r=await fetch('/api/gallery?section=featured',{cache:'no-store'}),d=await r.json(),item=(d.stickers||[])[0];
  link.replaceChildren();
  if(item){const img=document.createElement('img');img.src=item.media_url;img.alt='Figurinha indicada pelo administrador';link.href='/gallery?sticker='+encodeURIComponent(item.id);link.title='ADM indica: '+item.name;link.append(img);}
  else{link.href='/gallery';link.title='ADM indica';link.textContent='♪';}
 }catch{link.href='/gallery';link.textContent='♪';}
}
const adminLogin=document.getElementById('adminLogin'),adminLink=document.getElementById('adminRequestsLink'),adminLogout=document.getElementById('adminLogout');
async function refreshAdmin(){
 try{
  const r=await fetch('/api/admin/status',{cache:'no-store'}),d=await r.json(),yes=!!d.admin;
  if(adminLink)adminLink.hidden=!yes;
  if(adminLogout)adminLogout.hidden=!yes;
  if(adminLogin)adminLogin.hidden=yes;
  if(adminLoginPanel)adminLoginPanel.hidden=yes;
  const adminConnect=document.getElementById('adminConnectLink');
  const connection=document.getElementById('connection');
  if(adminConnect)adminConnect.hidden=!yes;
  if(connection)connection.hidden=!yes;
  const panel=document.getElementById('adminRequests');
  if(panel)panel.hidden=!yes;
  const dashboard=document.getElementById('adminDashboard');
  if(dashboard)dashboard.hidden=!yes;
  if(yes&&window.refreshAdminMode)await window.refreshAdminMode();
  if(yes&&window.loadAdminStats)await window.loadAdminStats();
  await refreshConnectionNotice(yes);
 }catch{}
}
async function refreshConnectionNotice(isAdmin){
 const modal=document.getElementById('connectModal');
 if(!modal||location.pathname==='/pair')return;
 try{
  const r=await fetch('/api/status',{cache:'no-store'}),s=await r.json();
  const connection=document.getElementById('connection');
  if(connection){connection.textContent=s.connected?'● WhatsApp conectado':'⌁ Conectar WhatsApp';connection.classList.toggle('ready',!!s.connected);}
  if(s.connected){modal.hidden=true;localStorage.removeItem('stickersom-maintenance-notice-until');return;}
  const until=Number(localStorage.getItem('stickersom-maintenance-notice-until')||0);
  if(!isAdmin&&until>Date.now())return;
  const title=document.getElementById('connectTitle'),message=document.getElementById('connectMessage'),action=document.getElementById('connectAction');
  if(title)title.textContent=isAdmin?'Conecte o WhatsApp':'WhatsApp em manutenção';
  if(message)message.textContent=isAdmin?'Conecte o WhatsApp do StickerSom para habilitar os envios e testar a conexão.':'O WhatsApp do StickerSom está temporariamente em manutenção. Tente novamente em 30 minutos.';
  if(action){action.hidden=!isAdmin;action.textContent='Conectar WhatsApp ↗';}
  modal.hidden=false;
 }catch{}
}
function closeConnectionNotice(){
 const modal=document.getElementById('connectModal');if(modal)modal.hidden=true;
 if(!document.getElementById('adminConnectLink')||document.getElementById('adminConnectLink').hidden)
  localStorage.setItem('stickersom-maintenance-notice-until',String(Date.now()+30*60*1000));
}
document.getElementById('closeConnect')?.addEventListener('click',closeConnectionNotice);
document.getElementById('laterConnect')?.addEventListener('click',closeConnectionNotice);
document.getElementById('connectModal')?.addEventListener('click',e=>{if(e.target.classList.contains('connect-backdrop'))closeConnectionNotice();});
document.querySelectorAll('.side-drawer a[href^="/"]').forEach(a=>a.addEventListener('click',closeMenu));
loadDrawerFeatured();
const adminLoginPanel=document.getElementById('adminLoginPanel'),adminPassword=document.getElementById('adminPassword'),adminLoginSubmit=document.getElementById('adminLoginSubmit'),adminLoginStatus=document.getElementById('adminLoginStatus');
adminLogin?.addEventListener('click',()=>{if(adminLoginPanel)adminLoginPanel.hidden=!adminLoginPanel.hidden;if(!adminLoginPanel?.hidden)adminPassword?.focus();});
async function submitAdminLogin(){
 const password=adminPassword?.value||'';if(!password)return;
 adminPassword.blur();
 if(adminLoginSubmit)adminLoginSubmit.disabled=true;
 if(adminLoginStatus)adminLoginStatus.textContent='Verificando…';
 try{
  const r=await fetch('/api/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password})}),d=await r.json();
  if(!r.ok)throw Error(d.error||'Não foi possível entrar.');
  adminPassword.value='';if(adminLoginPanel)adminLoginPanel.hidden=true;if(adminLoginStatus)adminLoginStatus.textContent='';
  closeMenu();await refreshAdmin();
 }catch(e){if(adminLoginStatus)adminLoginStatus.textContent=e.message;adminPassword?.focus();}
 finally{if(adminLoginSubmit)adminLoginSubmit.disabled=false;}
}
adminLoginSubmit?.addEventListener('click',submitAdminLogin);
adminPassword?.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();submitAdminLogin();}});

adminLogout?.addEventListener('click',async()=>{await fetch('/api/admin/logout',{method:'POST'});await refreshAdmin();closeMenu();});
adminLink?.addEventListener('click',()=>{closeMenu();});
refreshAdmin();
