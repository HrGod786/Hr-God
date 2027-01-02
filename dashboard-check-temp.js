
let guilds=[];

async function loadBotProfile(){
 try{
  const response=await fetch('/api/bot-profile');
  if(!response.ok)return;
  const bot=await response.json();
  document.querySelectorAll('[data-bot-avatar]').forEach(img=>img.src=bot.avatarUrl);
  document.querySelectorAll('[data-bot-name]').forEach(el=>el.textContent=bot.username||'HR GOD');
 }catch(error){console.log('Bot profile unavailable');}
}
loadBotProfile();



async function loadDashboard(){
 try{
  const me=await fetch('/api/me');
  const userData=await me.json();

  if(!userData.user){
   document.getElementById('login').style.display='grid';
   document.getElementById('app').style.display='none';
   return;
  }

  document.getElementById('login').style.display='none';
  document.getElementById('app').style.display='block';
  document.getElementById('welcomeUser').textContent='Logged in as '+userData.user.username;

  const response=await fetch('/api/guilds');
  const data=await response.json();
  guilds=data.guilds||[];

  const select=document.getElementById('serverSelect');
  select.replaceChildren();

  if(!guilds.length){
   select.add(new Option('No servers found',''));
  }else{
   guilds.forEach(g=>{
    select.add(new Option(g.name,g.id));
   });

   const saved=localStorage.getItem('hrGodSelectedGuild');
   if(saved && guilds.some(g=>g.id===saved)) select.value=saved;
   else select.value=guilds[0].id;

   localStorage.setItem('hrGodSelectedGuild',select.value);
   localStorage.setItem('hrGodSelectedGuildName',select.options[select.selectedIndex].text);
  }

  showPage('Overview');
 }catch(e){
  document.getElementById('welcomeUser').textContent='Unable to load dashboard. Refresh the page.';
 }
}

document.getElementById('serverSelect').addEventListener('change',e=>{
 localStorage.setItem('hrGodSelectedGuild',e.target.value);
 localStorage.setItem('hrGodSelectedGuildName',e.target.options[e.target.selectedIndex].text);
 showPage(document.getElementById('pageTitle').textContent);
});

function showPage(page){
 document.getElementById('pageTitle').textContent=page;
 document.querySelectorAll('.nav[data-page]').forEach(b=>{
  b.classList.toggle('active',b.dataset.page===page);
 });

 const selected=document.getElementById('serverSelect');
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';
 const content=document.getElementById('content');

 if(page==='Overview'){
  renderOverview();
 }else if(page==='Welcome'){
  renderWelcome();
 }else if(page==='Moderation' || page==='AutoMod'){
  renderModeration(page);
 }else if(page==='Reaction Roles'){
  renderReactionRoles();
 }else if(page==='Announcements'){
  renderAnnouncements();
 }else if(page==='Logs'){
  renderLogs();
 }else if(page==='Tickets'){
  renderTickets();
 }else if(page==='Giveaways'){
  renderGiveaways();
 }else if(page==='Leveling'){
  renderLeveling();
 }else if(page==='Economy'){
  renderEconomy();
 }else if(page==='Suggestions'){
  renderSuggestions();
 }else if(page==='Server Stats'){
  renderServerStats();
 }else if(page==='Settings'){
  renderGlobalSettings();
 }else if(page==='Autoroles'){
  renderAutoroles();
 }else if(page==='Custom Commands'){
  renderCustomCommands();
 }else if(page==='Premium'){
  renderPremium();
 }else{
  content.innerHTML=`
   <div class="section">
    <h2>${escapeHTML(page)} Settings</h2>
    <p class="muted">Selected server: ${escapeHTML(server)}</p>
    <div class="item">This section is ready for setup.</div>
    <p class="muted">More bot controls will be connected soon.</p>
   </div>`;
 }
}




async function renderReactionRoles(){
 const content=document.getElementById('content');
 const guildId=document.getElementById('serverSelect').value;

 if(!guildId){
  content.innerHTML='<div class="section">Please select a server first.</div>';
  return;
 }

 content.innerHTML='<div class="section">Loading Reaction Roles...</div>';

 try{
  const response=await fetch('/api/reaction-roles?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load Reaction Roles.');

  const channelOptions=data.channels.map(c=>
   `<option value="${escapeHTML(c.id)}">#${escapeHTML(c.name)}</option>`
  ).join('');

  const roleOptions=data.roles.sort((a,b)=>b.position-a.position).map(r=>
   `<option value="${escapeHTML(r.id)}">${escapeHTML(r.name)}</option>`
  ).join('');

  const channelNames=Object.fromEntries(data.channels.map(c=>[c.id,c.name]));
  const roleNames=Object.fromEntries(data.roles.map(r=>[r.id,r.name]));

  const existing=data.reactionRoles.map(item=>`
   <div class="item" style="margin:10px 0">
    <strong>${escapeHTML(item.emoji)}</strong>
    <p class="muted">Message ID: ${escapeHTML(item.messageId)}</p>
    <p class="muted">Channel: #${escapeHTML(channelNames[item.channelId]||'Unknown')}</p>
    <p class="muted">Role: ${escapeHTML(roleNames[item.roleId]||'Unknown')}</p>
    <button class="deleteReactionRole" data-message-id="${escapeHTML(item.messageId)}" data-emoji="${escapeHTML(item.emoji)}" style="background:#a83232;color:white;padding:9px 14px;border:0;border-radius:7px;cursor:pointer">DELETE</button>
   </div>
  `).join('');

  content.innerHTML=`
   <div class="section">
    <h2>✦ Create Reaction Role</h2>
    <p class="muted">Members can get or remove a role by reacting to your selected message.</p>

    <label>Text Channel</label>
    <select id="rrChannel" style="width:100%;padding:12px;margin:10px 0 20px;background:#101019;color:white;border:1px solid #333;border-radius:8px">
     <option value="">Select channel</option>${channelOptions}
    </select>

    <label>Message ID</label>
    <input id="rrMessage" type="text" placeholder="Enter Discord message ID"
     style="width:100%;padding:12px;margin:10px 0 20px;background:#101019;color:white;border:1px solid #333;border-radius:8px">

    <label>Emoji</label>
    <input id="rrEmoji" type="text" maxlength="32" placeholder="Example: 🎮"
     style="width:100%;padding:12px;margin:10px 0 20px;background:#101019;color:white;border:1px solid #333;border-radius:8px">

    <label>Role to Assign</label>
    <select id="rrRole" style="width:100%;padding:12px;margin:10px 0 20px;background:#101019;color:white;border:1px solid #333;border-radius:8px">
     <option value="">Select role</option>${roleOptions}
    </select>

    <button id="saveReactionRole" class="primary">CREATE REACTION ROLE</button>
    <p id="rrStatus" class="muted"></p>
   </div>

   <div class="section">
    <h2>✦ Existing Reaction Roles</h2>
    ${existing||'<p class="muted">No Reaction Roles configured yet.</p>'}
   </div>`;

  document.querySelectorAll('.deleteReactionRole').forEach(button=>{
   button.addEventListener('click',async()=>{
    const messageId=button.dataset.messageId;
    const emoji=button.dataset.emoji;

    if(!confirm('Delete this Reaction Role configuration?')) return;

    button.disabled=true;
    button.textContent='DELETING...';

    try{
     const response=await fetch('/api/reaction-roles',{
      method:'DELETE',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({guildId,messageId,emoji})
     });
     const result=await response.json();
     if(!response.ok) throw new Error(result.error||'Delete failed.');
     await renderReactionRoles();
    }catch(error){
     alert('Error: '+error.message);
     button.disabled=false;
     button.textContent='DELETE';
    }
   });
  });

  document.getElementById('saveReactionRole').addEventListener('click',async()=>{
   const button=document.getElementById('saveReactionRole');
   const status=document.getElementById('rrStatus');
   const channelId=document.getElementById('rrChannel').value;
   const messageId=document.getElementById('rrMessage').value.trim();
   const emoji=document.getElementById('rrEmoji').value.trim();
   const roleId=document.getElementById('rrRole').value;

   if(!channelId||!messageId||!emoji||!roleId){
    status.textContent='Please fill in all fields.';
    return;
   }

   button.disabled=true;
   button.textContent='SAVING...';
   status.textContent='';

   try{
    const result=await fetch('/api/reaction-roles',{
     method:'POST',
     headers:{'Content-Type':'application/json'},
     body:JSON.stringify({guildId,channelId,messageId,emoji,roleId})
    });
    const saved=await result.json();
    if(!result.ok) throw new Error(saved.error||'Save failed.');

    status.textContent='✓ '+saved.message;
    await renderReactionRoles();
   }catch(error){
    status.textContent='Error: '+error.message;
    button.disabled=false;
    button.textContent='CREATE REACTION ROLE';
   }
  });
 }catch(error){
  content.innerHTML='<div class="section">Error: '+escapeHTML(error.message)+'</div>';
 }
}


async function renderAnnouncements(){
 const content=document.getElementById('content');
 const guildId=document.getElementById('serverSelect').value;

 if(!guildId){
  content.innerHTML='<div class="section">Please select a server first.</div>';
  return;
 }

 content.innerHTML='<div class="section">Loading announcement channels...</div>';

 try{
  const response=await fetch('/api/announcements?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load channels.');

  const channelOptions=data.channels.map(c=>
   `<option value="${escapeHTML(c.id)}">#${escapeHTML(c.name)}</option>`
  ).join('');

  content.innerHTML=`
   <div class="section">
    <h2>✉ Create Announcement</h2>
    <p class="muted">Send a professional announcement to your Discord server.</p>

    <label>Announcement Channel</label>
    <select id="annChannel" style="width:100%;padding:12px;margin:10px 0 20px;background:#101019;color:white;border:1px solid #333;border-radius:8px">
     <option value="">Select channel</option>${channelOptions}
    </select>

    <label>Announcement Title</label>
    <input id="annTitle" maxlength="256" placeholder="Enter announcement title"
     style="width:100%;padding:12px;margin:10px 0 20px;background:#101019;color:white;border:1px solid #333;border-radius:8px">

    <label>Announcement Message</label>
    <textarea id="annMessage" maxlength="4000" rows="6" placeholder="Write your announcement here..."
     style="width:100%;padding:12px;margin:10px 0 10px;background:#101019;color:white;border:1px solid #333;border-radius:8px;resize:vertical"></textarea>
    <p class="muted"><span id="annCount">0</span>/4000 characters</p>

    <label style="display:flex;align-items:center;gap:10px;margin:16px 0">
     <input id="annEveryone" type="checkbox" style="width:18px;height:18px">
     Ping @everyone
    </label>
    <p class="muted">Only enable this when the announcement is important. Discord channel permissions must allow the bot to mention everyone.</p>

    <div class="item" style="margin:18px 0">
     <h3>✦ Live Preview</h3>
     <div style="background:#171722;padding:16px;border-radius:8px;border-left:4px solid #5865F2">
      <p id="annPreviewPing" style="color:#f0b232;margin:0 0 8px"></p>
      <h3 id="annPreviewTitle" style="margin:0 0 10px">Announcement Title</h3>
      <p id="annPreviewMessage" style="white-space:pre-wrap;margin:0">Your announcement message will appear here.</p>
      <p class="muted" style="margin:14px 0 0">HR GOD MARKET</p>
     </div>
    </div>

    <button id="sendAnnouncement" class="primary">SEND ANNOUNCEMENT</button>
    <p id="annStatus" class="muted"></p>
   </div>`;

  const title=document.getElementById('annTitle');
  const message=document.getElementById('annMessage');
  const everyone=document.getElementById('annEveryone');

  function updateAnnouncementPreview(){
   document.getElementById('annPreviewTitle').textContent=title.value||'Announcement Title';
   document.getElementById('annPreviewMessage').textContent=message.value||'Your announcement message will appear here.';
   document.getElementById('annPreviewPing').textContent=everyone.checked?'@everyone':'';
   document.getElementById('annCount').textContent=message.value.length;
  }

  title.addEventListener('input',updateAnnouncementPreview);
  message.addEventListener('input',updateAnnouncementPreview);
  everyone.addEventListener('change',updateAnnouncementPreview);

  document.getElementById('sendAnnouncement').addEventListener('click',async()=>{
   const button=document.getElementById('sendAnnouncement');
   const status=document.getElementById('annStatus');
   const channelId=document.getElementById('annChannel').value;
   const announcementTitle=title.value.trim();
   const announcementMessage=message.value.trim();

   if(!channelId||!announcementTitle||!announcementMessage){
    status.textContent='Please select a channel and fill in the title and message.';
    return;
   }

   if(everyone.checked&&!confirm('This will ping everyone in the server. Continue?')){
    return;
   }

   button.disabled=true;
   button.textContent='SENDING...';
   status.textContent='';

   try{
    const sendResponse=await fetch('/api/announcements',{
     method:'POST',
     headers:{'Content-Type':'application/json'},
     body:JSON.stringify({
      guildId,
      channelId,
      title:announcementTitle,
      message:announcementMessage,
      everyone:everyone.checked
     })
    });

    const result=await sendResponse.json();
    if(!sendResponse.ok) throw new Error(result.error||'Announcement failed.');

    status.textContent='✓ '+result.message;
    title.value='';
    message.value='';
    everyone.checked=false;
    updateAnnouncementPreview();
   }catch(error){
    status.textContent='Error: '+error.message;
   }finally{
    button.disabled=false;
    button.textContent='SEND ANNOUNCEMENT';
   }
  });

 }catch(error){
  content.innerHTML='<div class="section">Error: '+escapeHTML(error.message)+'</div>';
 }
}


async function renderLogs(){
 const content=document.getElementById('content');
 const selected=document.getElementById('serverSelect');
 const guildId=selected.value;
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';

 if(!guildId){
  content.innerHTML='<div class="section">Please select a server first.</div>';
  return;
 }

 const groups={
  Members:{memberJoin:'Member Join',memberLeave:'Member Leave'},
  Messages:{messageDelete:'Message Delete',messageEdit:'Message Edit'},
  Moderation:{ban:'Member Ban',unban:'Member Unban'},
  Roles:{roleCreate:'Role Create',roleDelete:'Role Delete',roleUpdate:'Role Update'},
  Channels:{channelCreate:'Channel Create',channelDelete:'Channel Delete'},
  Voice:{voiceJoin:'Voice Join',voiceLeave:'Voice Leave'}
 };

 content.innerHTML='<div class="section"><h2>Loading Logs Settings...</h2></div>';

 try{
  const response=await fetch('/api/logs?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load Logs settings.');

  const channelOptions=data.channels.map(channel=>
   `<option value="${escapeHTML(channel.id)}" ${channel.id===data.channelId?'selected':''}>#${escapeHTML(channel.name)}</option>`
  ).join('');

  const groupHTML=Object.entries(groups).map(([group,events])=>`
   <div class="section" style="margin-top:14px">
    <h3>${group}</h3>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px">
     ${Object.entries(events).map(([key,label])=>`
      <label style="display:flex;align-items:center;gap:9px;padding:10px;border:1px solid var(--border,#444);border-radius:8px">
       <input type="checkbox" class="log-event" data-event="${key}" ${data.events[key]!==false?'checked':''}>
       <span>${label}</span>
      </label>
     `).join('')}
    </div>
   </div>
  `).join('');

  content.innerHTML=`
   <div class="section">
    <h2>Logs Settings</h2>
    <p class="muted">Selected server: ${escapeHTML(server)}</p>
    <label for="logsChannel"><b>Log Channel</b></label>
    <select id="logsChannel" style="display:block;width:100%;max-width:420px;margin:10px 0 18px;padding:10px">
     <option value="">Select a log channel</option>
     ${channelOptions}
    </select>
    <p class="muted">Choose which events you want to log in this server.</p>
   </div>
   ${groupHTML}
   <div class="section" style="margin-top:14px">
    <button id="saveLogs" class="primary">SAVE LOG SETTINGS</button>
    <p id="logsStatus" class="muted" style="margin-top:12px"></p>
    <p class="muted">These are saved preferences. Live event logging requires bot event integration.</p>
   </div>
  `;

  const saveButton=document.getElementById('saveLogs');
  const status=document.getElementById('logsStatus');

  saveButton.addEventListener('click',async()=>{
   const channelId=document.getElementById('logsChannel').value;
   const events={};
   document.querySelectorAll('.log-event').forEach(input=>{
    events[input.dataset.event]=input.checked;
   });

   saveButton.disabled=true;
   saveButton.textContent='SAVING...';
   status.textContent='';

   try{
    const saveResponse=await fetch('/api/logs',{
     method:'POST',
     headers:{'Content-Type':'application/json'},
     body:JSON.stringify({guildId,channelId,events})
    });
    const result=await saveResponse.json();
    if(!saveResponse.ok) throw new Error(result.error||'Could not save Logs settings.');
    status.textContent='✓ '+result.message;
   }catch(error){
    status.textContent='Error: '+error.message;
   }finally{
    saveButton.disabled=false;
    saveButton.textContent='SAVE LOG SETTINGS';
   }
  });
 }catch(error){
  content.innerHTML='<div class="section">Error: '+escapeHTML(error.message)+'</div>';
 }
}


async function renderTickets(){
 const content=document.getElementById('content');
 const selected=document.getElementById('serverSelect');
 const guildId=selected.value;
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';

 if(!guildId){
  content.innerHTML='<div class="section">Please select a server first.</div>';
  return;
 }

 content.innerHTML='<div class="section"><h2>Loading Tickets Settings...</h2></div>';

 try{
  const response=await fetch('/api/tickets?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load Tickets settings.');

  const optionList=(items,selectedId,placeholder)=>`
   <option value="">${placeholder}</option>
   ${items.map(item=>`<option value="${escapeHTML(item.id)}" ${item.id===selectedId?'selected':''}>${escapeHTML(item.name)}</option>`).join('')}
  `;

  content.innerHTML=`
   <div class="section">
    <h2>🎫 Tickets Settings</h2>
    <p class="muted">Selected server: ${escapeHTML(server)}</p>
    <p class="muted">Configure the ticket system separately for this server.</p>
   </div>
   <div class="section" style="margin-top:14px">
    <h3>Ticket Setup</h3>
    <label><b>Ticket Category</b></label>
    <select id="ticketCategory" style="display:block;width:100%;max-width:440px;margin:8px 0 16px;padding:10px">
     ${optionList(data.categories,data.settings.categoryId,'Select ticket category')}
    </select>

    <label><b>Support Log Channel</b></label>
    <select id="ticketLogChannel" style="display:block;width:100%;max-width:440px;margin:8px 0 16px;padding:10px">
     ${optionList(data.channels,data.settings.logChannelId,'Select support log channel')}
    </select>

    <label><b>Ticket Panel Channel</b></label>
    <select id="ticketPanelChannel" style="display:block;width:100%;max-width:440px;margin:8px 0 16px;padding:10px">
     ${optionList(data.channels,data.settings.panelChannelId,'Select ticket panel channel')}
    </select>

    <label><b>Support Staff Role</b></label>
    <select id="ticketStaffRole" style="display:block;width:100%;max-width:440px;margin:8px 0 16px;padding:10px">
     ${optionList(data.roles,data.settings.staffRoleId,'Select staff role')}
    </select>

    <label for="ticketCreateMessage"><b>Ticket Create Message</b></label>
    <textarea id="ticketCreateMessage" maxlength="1000" rows="4" style="display:block;width:100%;max-width:600px;margin:8px 0 16px;padding:10px">${escapeHTML(data.settings.createMessage)}</textarea>

    <button id="saveTickets" class="primary">SAVE TICKET SETTINGS</button>
    <p id="ticketsStatus" class="muted" style="margin-top:12px"></p>
   </div>
   <div class="section" style="margin-top:14px">
    <h3>Coming in Bot Integration</h3>
    <p class="muted">Ticket creation button, private ticket channels, claim, close and transcript actions require the bot event integration. Saving these settings does not publish a ticket panel yet.</p>
   </div>
  `;

  const button=document.getElementById('saveTickets');
  const status=document.getElementById('ticketsStatus');

  button.addEventListener('click',async()=>{
   const payload={
    guildId,
    categoryId:document.getElementById('ticketCategory').value,
    logChannelId:document.getElementById('ticketLogChannel').value,
    panelChannelId:document.getElementById('ticketPanelChannel').value,
    staffRoleId:document.getElementById('ticketStaffRole').value,
    createMessage:document.getElementById('ticketCreateMessage').value
   };

   button.disabled=true;
   button.textContent='SAVING...';
   status.textContent='';

   try{
    const saveResponse=await fetch('/api/tickets',{
     method:'POST',
     headers:{'Content-Type':'application/json'},
     body:JSON.stringify(payload)
    });
    const result=await saveResponse.json();
    if(!saveResponse.ok) throw new Error(result.error||'Could not save Tickets settings.');
    status.textContent='✓ '+result.message;
   }catch(error){
    status.textContent='Error: '+error.message;
   }finally{
    button.disabled=false;
    button.textContent='SAVE TICKET SETTINGS';
   }
  });
 }catch(error){
  content.innerHTML='<div class="section">Error: '+escapeHTML(error.message)+'</div>';
 }
}



async function renderLeveling(){
 const content=document.getElementById('content'),sel=document.getElementById('serverSelect'),guildId=sel.value;
 if(!guildId){content.innerHTML='<div class="section">Please select a server first.</div>';return;}
 content.innerHTML='<div class="section">Loading Leveling settings...</div>';
 try{
  const response=await fetch('/api/leveling?guildId='+encodeURIComponent(guildId)),data=await response.json();
  if(!response.ok)throw new Error(data.error||'Could not load settings');
  const channels=data.channels.map(c=>`<option value="${escapeHTML(c.id)}" ${c.id===data.channelId?'selected':''}>#${escapeHTML(c.name)}</option>`).join('');
  const roles=data.roles.map(r=>`<option value="${escapeHTML(r.id)}" ${r.id===data.rewardRole?'selected':''}>${escapeHTML(r.name)}</option>`).join('');
  content.innerHTML=`
   <div class="section"><h2>⭐ Leveling System</h2><label><input id="lvEnabled" type="checkbox" ${data.enabled?'checked':''}> Enable Leveling</label></div>
   <div class="section"><h2>XP Settings</h2><label>Minimum XP</label><input id="lvMin" type="number" min="1" max="100" value="${data.xpMin}"><label>Maximum XP</label><input id="lvMax" type="number" min="1" max="100" value="${data.xpMax}"><label>Cooldown (seconds)</label><input id="lvCool" type="number" min="5" max="3600" value="${data.cooldown}"></div>
   <div class="section"><h2>Level-Up Announcement</h2><label>Channel</label><select id="lvChannel"><option value="">Disabled</option>${channels}</select><label>Message</label><textarea id="lvMessage" rows="4" maxlength="1000">${escapeHTML(data.message)}</textarea><p class="muted">Placeholders: {user}, {level}</p></div>
   <div class="section"><h2>Level Reward</h2><label>Reward Level</label><input id="lvRewardLevel" type="number" min="1" max="100" value="${data.rewardLevel}"><label>Reward Role</label><select id="lvRole"><option value="">No reward role</option>${roles}</select></div>
   <div class="section"><button id="lvSave" class="primary">SAVE LEVELING SETTINGS</button><p id="lvStatus" class="muted"></p></div>
   <div class="section"><p class="muted">Settings save here. Live XP tracking and automatic rewards still require bot integration.</p></div>`;
  document.getElementById('lvSave').addEventListener('click',async()=>{
   const btn=document.getElementById('lvSave'),status=document.getElementById('lvStatus');btn.disabled=true;btn.textContent='SAVING...';
   try{
    const r=await fetch('/api/leveling',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({guildId,enabled:document.getElementById('lvEnabled').checked,xpMin:Number(document.getElementById('lvMin').value),xpMax:Number(document.getElementById('lvMax').value),cooldown:Number(document.getElementById('lvCool').value),channelId:document.getElementById('lvChannel').value,message:document.getElementById('lvMessage').value,rewardLevel:Number(document.getElementById('lvRewardLevel').value),rewardRole:document.getElementById('lvRole').value})});
    const result=await r.json();if(!r.ok)throw new Error(result.error||'Save failed');status.textContent='✓ '+result.message;
   }catch(e){status.textContent='Error: '+e.message;}finally{btn.disabled=false;btn.textContent='SAVE LEVELING SETTINGS';}
  });
 }catch(e){content.innerHTML='<div class="section">Error: '+escapeHTML(e.message)+'</div>';}
}

async function renderGiveaways(){
 const content=document.getElementById('content');
 const selected=document.getElementById('serverSelect');
 const guildId=selected.value;
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';

 if(!guildId){
  content.innerHTML='<div class="section">Please select a server first.</div>';
  return;
 }

 content.innerHTML='<div class="section"><h2>Loading Giveaway Settings...</h2></div>';

 try{
  const response=await fetch('/api/giveaways?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load Giveaway settings.');

  const channelOptions=data.channels.map(c=>
   `<option value="${escapeHTML(c.id)}" ${c.id===data.settings.channelId?'selected':''}>#${escapeHTML(c.name)}</option>`
  ).join('');

  const durations=[
   ['10m','10 Minutes'],['1h','1 Hour'],['6h','6 Hours'],
   ['12h','12 Hours'],['1d','1 Day'],['3d','3 Days'],['7d','7 Days']
  ];

  content.innerHTML=`
   <div class="section">
    <h2>🎁 Giveaways Settings</h2>
    <p class="muted">Selected server: ${escapeHTML(server)}</p>
    <p class="muted">Configure giveaway defaults for this server.</p>
   </div>
   <div class="section" style="margin-top:14px">
    <h3>Giveaway Setup</h3>
    <label><b>Giveaway Channel</b></label>
    <select id="giveawayChannel" style="display:block;width:100%;max-width:440px;margin:8px 0 16px;padding:10px">
     <option value="">Select giveaway channel</option>
     ${channelOptions}
    </select>

    <label for="giveawayPrize"><b>Prize Name</b></label>
    <input id="giveawayPrize" maxlength="100" value="${escapeHTML(data.settings.prize)}" placeholder="Enter giveaway prize" style="display:block;width:100%;max-width:440px;margin:8px 0 16px;padding:10px">

    <label for="giveawayWinners"><b>Number of Winners</b></label>
    <input id="giveawayWinners" type="number" min="1" max="20" value="${data.settings.winners}" style="display:block;width:100%;max-width:180px;margin:8px 0 16px;padding:10px">

    <label for="giveawayDuration"><b>Giveaway Duration</b></label>
    <select id="giveawayDuration" style="display:block;width:100%;max-width:440px;margin:8px 0 16px;padding:10px">
     ${durations.map(([value,label])=>`<option value="${value}" ${data.settings.duration===value?'selected':''}>${label}</option>`).join('')}
    </select>

    <label for="giveawayHost"><b>Host / Sponsor Name (Optional)</b></label>
    <input id="giveawayHost" maxlength="80" value="${escapeHTML(data.settings.host)}" placeholder="Enter host name" style="display:block;width:100%;max-width:440px;margin:8px 0 16px;padding:10px">

    <label for="giveawayDescription"><b>Giveaway Description</b></label>
    <textarea id="giveawayDescription" maxlength="1000" rows="4" placeholder="Write giveaway details..." style="display:block;width:100%;max-width:600px;margin:8px 0 16px;padding:10px">${escapeHTML(data.settings.description)}</textarea>

    <button id="saveGiveaway" class="primary">SAVE GIVEAWAY SETTINGS</button>
    <p id="giveawayStatus" class="muted" style="margin-top:12px"></p>
   </div>
   <div class="section" style="margin-top:14px">
    <h3>Bot Integration</h3>
    <p class="muted">These are saved giveaway defaults. Starting giveaways, entry buttons, automatic ending and winner selection require bot integration. Saving will not start a giveaway.</p>
   </div>
  `;

  const button=document.getElementById('saveGiveaway');
  const status=document.getElementById('giveawayStatus');

  button.addEventListener('click',async()=>{
   const payload={
    guildId,
    channelId:document.getElementById('giveawayChannel').value,
    prize:document.getElementById('giveawayPrize').value,
    winners:Number(document.getElementById('giveawayWinners').value),
    duration:document.getElementById('giveawayDuration').value,
    host:document.getElementById('giveawayHost').value,
    description:document.getElementById('giveawayDescription').value
   };

   button.disabled=true;
   button.textContent='SAVING...';
   status.textContent='';

   try{
    const saveResponse=await fetch('/api/giveaways',{
     method:'POST',
     headers:{'Content-Type':'application/json'},
     body:JSON.stringify(payload)
    });
    const result=await saveResponse.json();
    if(!saveResponse.ok) throw new Error(result.error||'Could not save Giveaway settings.');
    status.textContent='✓ '+result.message;
   }catch(error){
    status.textContent='Error: '+error.message;
   }finally{
    button.disabled=false;
    button.textContent='SAVE GIVEAWAY SETTINGS';
   }
  });
 }catch(error){
  content.innerHTML='<div class="section">Error: '+escapeHTML(error.message)+'</div>';
 }
}


async function renderEconomy(){
 const content=document.getElementById('content');
 const selected=document.getElementById('serverSelect');
 const guildId=selected.value;
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';
 if(!guildId){
  content.innerHTML='<div class="section">Please select a server first.</div>';
  return;
 }
 content.innerHTML='<div class="section">Loading Economy settings...</div>';
 try{
  const response=await fetch('/api/economy?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load Economy settings.');
  content.innerHTML=`
   <div class="section">
    <h2>💰 Economy Settings</h2>
    <p class="muted">Selected server: ${escapeHTML(server)}</p>
    <label><input id="ecoEnabled" type="checkbox" ${data.enabled?'checked':''}> Enable Economy</label>
   </div>
   <div class="section">
    <h3>Starting Balance</h3>
    <label>New Member Starting Balance</label>
    <input id="ecoStart" type="number" min="0" max="1000000000" value="${data.startingBalance}">
   </div>
   <div class="section">
    <h3>Daily Reward</h3>
    <label>Daily Claim Reward</label>
    <input id="ecoDaily" type="number" min="0" max="10000000" value="${data.dailyReward}">
   </div>
   <div class="section">
    <h3>Work Rewards</h3>
    <label>Minimum Work Reward</label>
    <input id="ecoMin" type="number" min="0" max="10000000" value="${data.workMin}">
    <label>Maximum Work Reward</label>
    <input id="ecoMax" type="number" min="0" max="10000000" value="${data.workMax}">
    <label>Work Cooldown (seconds)</label>
    <input id="ecoCooldown" type="number" min="5" max="86400" value="${data.workCooldown}">
   </div>
   <div class="section">
    <h3>Currency & Bank</h3>
    <label>Currency Name</label>
    <input id="ecoCurrency" maxlength="12" value="${escapeHTML(data.currency)}" placeholder="Coins">
    <label><input id="ecoBank" type="checkbox" ${data.bankEnabled?'checked':''}> Enable Bank</label>
   </div>
   <div class="section">
    <button id="ecoSave" class="primary">SAVE ECONOMY SETTINGS</button>
    <p id="ecoStatus" class="muted"></p>
   </div>
   <div class="section">
    <p class="muted">These settings are saved for this server. Actual balance, daily claims, work commands and bank features require bot integration.</p>
   </div>`;
  document.getElementById('ecoSave').addEventListener('click',async()=>{
   const button=document.getElementById('ecoSave');
   const status=document.getElementById('ecoStatus');
   button.disabled=true;
   button.textContent='SAVING...';
   try{
    const r=await fetch('/api/economy',{
     method:'POST',
     headers:{'Content-Type':'application/json'},
     body:JSON.stringify({
      guildId,
      enabled:document.getElementById('ecoEnabled').checked,
      startingBalance:Number(document.getElementById('ecoStart').value),
      dailyReward:Number(document.getElementById('ecoDaily').value),
      workMin:Number(document.getElementById('ecoMin').value),
      workMax:Number(document.getElementById('ecoMax').value),
      workCooldown:Number(document.getElementById('ecoCooldown').value),
      currency:document.getElementById('ecoCurrency').value,
      bankEnabled:document.getElementById('ecoBank').checked
     })
    });
    const result=await r.json();
    if(!r.ok) throw new Error(result.error||'Save failed.');
    status.textContent='✓ '+result.message;
   }catch(e){status.textContent='Error: '+e.message;}
   finally{
    button.disabled=false;
    button.textContent='SAVE ECONOMY SETTINGS';
   }
  });
 }catch(e){
  content.innerHTML='<div class="section">Error: '+escapeHTML(e.message)+'</div>';
 }
}






async function renderGlobalSettings(){
 const content=document.getElementById('content');
 const selected=document.getElementById('serverSelect');
 const guildId=selected.value;
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';
 if(!guildId){content.innerHTML='<div class="section">Please select a server first.</div>';return;}
 content.innerHTML='<div class="section">Loading Global Settings...</div>';
 try{
  const r=await fetch('/api/global-settings?guildId='+encodeURIComponent(guildId));
  const data=await r.json();
  if(!r.ok)throw new Error(data.error||'Could not load settings.');

  const makeOptions=(items,chosen)=>items.map(x=>'<option value="'+escapeHTML(x.id)+'" '+(chosen.includes(x.id)?'selected':'')+'>'+escapeHTML(x.name)+'</option>').join('');
  const channelSelect=(id,label,chosen)=>'<label>'+label+'</label><select id="'+id+'" multiple size="5" style="width:100%;min-height:110px">'+makeOptions(data.channels,chosen)+'</select><p class="muted">Hold Ctrl or use multi-select on your device to select multiple items.</p>';
  const roleSelect=(id,label,chosen)=>'<label>'+label+'</label><select id="'+id+'" multiple size="5" style="width:100%;min-height:110px">'+makeOptions(data.roles,chosen)+'</select><p class="muted">You can select multiple roles.</p>';

  content.innerHTML=`
   <div class="section">
    <h2>🌐 Global Settings</h2>
    <p class="muted">Selected server: ${escapeHTML(server)}</p>
    <p class="muted">These settings are stored separately for each server.</p>
   </div>
   <div class="section">
    <h3>Ignore Overwrites</h3>
    ${channelSelect('gsIgnoreChannels','Ignore overwrites in channels/categories',data.ignoreOverwriteChannels)}
    ${roleSelect('gsIgnoreRoles','Roles that ignore overwrites',data.ignoreOverwriteRoles)}
   </div>
   <div class="section">
    <h3>Ignored Channels & Roles</h3>
    ${channelSelect('gsIgnoredChannels','Ignored channels/categories',data.ignoredChannels)}
    ${roleSelect('gsIgnoredRoles','Ignored roles',data.ignoredRoles)}
   </div>
   <div class="section">
    <h3>Bot Access</h3>
    ${channelSelect('gsBotChannels','Bot Channels',data.botChannels)}
    <label>Bot Manager Role</label>
    <select id="gsManagerRole" style="width:100%">
     <option value="">No bot manager selected</option>
     ${makeOptions(data.roles,data.botManagerRole?[data.botManagerRole]:[])}
    </select>
    <label style="display:block;margin-top:14px"><input id="gsModOnly" type="checkbox" ${data.modOnly?'checked':''}> Entire bot mod only</label>
    <label style="display:block;margin-top:14px"><input id="gsElevated" type="checkbox" ${data.allowElevatedRoles?'checked':''}> Allow bot to assign roles with elevated permissions</label>
    <button class="btn" id="gsGlobalSave" type="button">SAVE GLOBAL SETTINGS</button>
    <p class="muted" id="gsGlobalStatus" aria-live="polite"></p>
   </div>
   <div class="section"><p class="muted">Saving stores these preferences. They will affect bot command permissions only after bot-side integration.</p></div>`;

  const getSelected=id=>Array.from(document.getElementById(id).selectedOptions).map(o=>o.value);
  document.getElementById('gsGlobalSave').onclick=async()=>{
   const btn=document.getElementById('gsGlobalSave');
   const status=document.getElementById('gsGlobalStatus');
   btn.disabled=true;btn.textContent='SAVING...';
   try{
    const body={
     guildId,
     ignoreOverwriteChannels:getSelected('gsIgnoreChannels'),
     ignoredChannels:getSelected('gsIgnoredChannels'),
     ignoreOverwriteRoles:getSelected('gsIgnoreRoles'),
     ignoredRoles:getSelected('gsIgnoredRoles'),
     botChannels:getSelected('gsBotChannels'),
     botManagerRole:document.getElementById('gsManagerRole').value,
     modOnly:document.getElementById('gsModOnly').checked,
     allowElevatedRoles:document.getElementById('gsElevated').checked
    };
    const response=await fetch('/api/global-settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const result=await response.json();
    if(!response.ok)throw new Error(result.error||'Save failed.');
    status.textContent='✓ '+result.message;
   }catch(e){status.textContent='Error: '+e.message;}
   finally{btn.disabled=false;btn.textContent='SAVE GLOBAL SETTINGS';}
  };
 }catch(e){
  content.innerHTML='<div class="section">Error: '+escapeHTML(e.message)+'</div>';
 }
}

async function renderGeneralSettings(){
 const content=document.getElementById('content');
 const selected=document.getElementById('serverSelect');
 const guildId=selected.value;
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';
 if(!guildId){content.innerHTML='<div class="section">Please select a server first.</div>';return;}
 content.innerHTML='<div class="section">Loading General Settings...</div>';
 try{
  const r=await fetch('/api/general-settings?guildId='+encodeURIComponent(guildId));
  const data=await r.json();
  if(!r.ok)throw new Error(data.error||'Could not load settings.');
  content.innerHTML=`
   <div class="section">
    <h2>⚙ General Settings</h2>
    <p class="muted">Selected server: ${escapeHTML(server)}</p>
    <label>Command Prefix</label>
    <input id="gsPrefix" maxlength="3" value="${escapeHTML(data.prefix)}" placeholder="!">
    <p class="muted">Example: !help</p>
   </div>
   <div class="section">
    <h3>Bot Preferences</h3>
    <label>Bot Language</label>
    <select id="gsLanguage">
     <option value="English" ${data.language==='English'?'selected':''}>English</option>
     <option value="Hindi" ${data.language==='Hindi'?'selected':''}>Hindi</option>
    </select>
    <label>Server Timezone</label>
    <select id="gsTimezone">
     ${['Asia/Kolkata','UTC','Europe/London','America/New_York'].map(x=>`<option value="${x}" ${data.timezone===x?'selected':''}>${x}</option>`).join('')}
    </select>
    <label style="display:block;margin-top:15px"><input id="gsCommands" type="checkbox" ${data.commandsEnabled?'checked':''}> Enable Bot Commands</label>
    <button class="btn" id="gsSave" type="button">SAVE GENERAL SETTINGS</button>
    <p class="muted" id="gsStatus" aria-live="polite"></p>
   </div>
   <div class="section"><p class="muted">These preferences are saved per server. Existing bot commands will use them only after bot-side integration.</p></div>`;
  document.getElementById('gsSave').onclick=async()=>{
   const b=document.getElementById('gsSave');
   const status=document.getElementById('gsStatus');
   b.disabled=true;b.textContent='SAVING...';
   try{
    const r=await fetch('/api/general-settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({guildId,prefix:document.getElementById('gsPrefix').value,language:document.getElementById('gsLanguage').value,timezone:document.getElementById('gsTimezone').value,commandsEnabled:document.getElementById('gsCommands').checked})});
    const result=await r.json();
    if(!r.ok)throw new Error(result.error||'Save failed.');
    status.textContent='✓ '+result.message;
   }catch(e){status.textContent='Error: '+e.message;}
   finally{b.disabled=false;b.textContent='SAVE GENERAL SETTINGS';}
  };
 }catch(e){content.innerHTML='<div class="section">Error: '+escapeHTML(e.message)+'</div>';}
}

async function renderAutoroles(){
 const content=document.getElementById('content');
 const selected=document.getElementById('serverSelect');
 const guildId=selected.value;
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';
 if(!guildId){content.innerHTML='<div class="section">Please select a server first.</div>';return;}
 content.innerHTML='<div class="section">Loading Autoroles...</div>';
 try{
  const r=await fetch('/api/autoroles?guildId='+encodeURIComponent(guildId));
  const data=await r.json();
  if(!r.ok)throw new Error(data.error||'Could not load roles.');
  const selectedIds=new Set(data.roleIds||[]);
  content.innerHTML=`
   <div class="section">
    <h2>👥 Autoroles Settings</h2>
    <p class="muted">Selected server: ${escapeHTML(server)}</p>
    <label><input type="checkbox" id="arEnabled" ${data.enabled?'checked':''}> Enable Autoroles</label>
   </div>
   <div class="section">
    <h3>Roles for New Members</h3>
    <p class="muted">Choose up to 10 roles to assign when a member joins.</p>
    <div id="arRoleList"></div>
    <p class="muted" id="arCount"></p>
    <button class="btn" id="arSave" type="button">SAVE AUTOROLES</button>
    <p class="muted" id="arStatus" aria-live="polite"></p>
   </div>
   <div class="section">
    <p class="muted">Note: Saving stores your settings. Automatic role assignment requires bot integration and suitable role permissions.</p>
   </div>`;
  const list=document.getElementById('arRoleList');
  list.innerHTML=data.roles.map(role=>`
   <label style="display:block;padding:9px;margin:5px 0" class="item">
    <input type="checkbox" class="arRole" value="${escapeHTML(role.id)}" ${selectedIds.has(role.id)?'checked':''}>
    ${escapeHTML(role.name)}
   </label>`).join('')||'<p class="muted">No assignable roles found.</p>';
  const count=()=>document.getElementById('arCount').textContent=
   list.querySelectorAll('.arRole:checked').length+' / 10 roles selected';
  list.addEventListener('change',e=>{
   if(!e.target.classList.contains('arRole'))return;
   if(list.querySelectorAll('.arRole:checked').length>10){
    e.target.checked=false;
    document.getElementById('arStatus').textContent='Maximum 10 roles allowed.';
   }
   count();
  });
  count();
  document.getElementById('arSave').onclick=async()=>{
   const b=document.getElementById('arSave');
   const status=document.getElementById('arStatus');
   const roleIds=[...list.querySelectorAll('.arRole:checked')].map(x=>x.value);
   b.disabled=true;b.textContent='SAVING...';
   try{
    const r=await fetch('/api/autoroles',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({guildId,enabled:document.getElementById('arEnabled').checked,roleIds})});
    const result=await r.json();
    if(!r.ok)throw new Error(result.error||'Save failed.');
    status.textContent='✓ '+result.message;
   }catch(e){status.textContent='Error: '+e.message;}
   finally{b.disabled=false;b.textContent='SAVE AUTOROLES';}
  };
 }catch(e){content.innerHTML='<div class="section">Error: '+escapeHTML(e.message)+'</div>';}
}

async function renderCustomCommands(){
 const content=document.getElementById('content');
 const selected=document.getElementById('serverSelect');
 const guildId=selected.value;
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';
 if(!guildId){content.innerHTML='<div class="section">Please select a server first.</div>';return;}
 content.innerHTML='<div class="section">Loading Custom Commands...</div>';
 try{
  const r=await fetch('/api/custom-commands?guildId='+encodeURIComponent(guildId));
  const data=await r.json();
  if(!r.ok)throw new Error(data.error||'Could not load settings.');
  let commands=Array.isArray(data.commands)?data.commands:[];
  content.innerHTML=`
   <div class="section">
    <h2>⌨ Custom Commands Settings</h2>
    <p class="muted">Selected server: ${escapeHTML(server)}</p>
    <p class="muted">Create up to 25 commands. Example: !rules</p>
   </div>
   <div class="section">
    <button class="btn" id="ccAdd" type="button">＋ ADD COMMAND</button>
    <div id="ccList"></div>
    <p class="muted" id="ccCount"></p>
    <button class="btn" id="ccSave" type="button">SAVE CUSTOM COMMANDS</button>
    <p class="muted" id="ccStatus" aria-live="polite"></p>
   </div>
   <div class="section"><p class="muted">Discord responses require bot-side integration. Saving here does not activate commands yet.</p></div>`;
  const list=document.getElementById('ccList');
  const draw=()=>{
   list.innerHTML=commands.map((c,i)=>`
    <div class="item" style="margin:12px 0;padding:14px">
     <strong>Command ${i+1}</strong>
     <button type="button" class="btn ccDelete" data-i="${i}">DELETE</button>
     <label>Trigger</label>
     <input class="ccTrigger" data-i="${i}" maxlength="33" placeholder="!rules" value="${escapeHTML(c.trigger||'')}">
     <label>Response</label>
     <textarea class="ccResponse" data-i="${i}" maxlength="2000" rows="4" placeholder="Write response...">${escapeHTML(c.response||'')}</textarea>
     <label><input class="ccEnabled" data-i="${i}" type="checkbox" ${c.enabled===false?'':'checked'}> Enable command</label>
    </div>`).join('');
   document.getElementById('ccCount').textContent=commands.length+' / 25 commands';
  };
  draw();
  document.getElementById('ccAdd').onclick=()=>{
   if(commands.length>=25){document.getElementById('ccStatus').textContent='Maximum 25 commands allowed.';return;}
   commands.push({trigger:'',response:'',enabled:true});draw();
  };
  list.addEventListener('input',e=>{
   const i=Number(e.target.dataset.i);
   if(!commands[i])return;
   if(e.target.classList.contains('ccTrigger'))commands[i].trigger=e.target.value;
   if(e.target.classList.contains('ccResponse'))commands[i].response=e.target.value;
  });
  list.addEventListener('change',e=>{
   const i=Number(e.target.dataset.i);
   if(commands[i]&&e.target.classList.contains('ccEnabled'))commands[i].enabled=e.target.checked;
  });
  list.addEventListener('click',e=>{
   const b=e.target.closest('.ccDelete');
   if(!b)return;
   commands.splice(Number(b.dataset.i),1);draw();
  });
  document.getElementById('ccSave').onclick=async()=>{
   const b=document.getElementById('ccSave');
   const status=document.getElementById('ccStatus');
   b.disabled=true;b.textContent='SAVING...';
   try{
    const r=await fetch('/api/custom-commands',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({guildId,commands})});
    const result=await r.json();
    if(!r.ok)throw new Error(result.error||'Save failed.');
    status.textContent='✓ '+result.message;
   }catch(e){status.textContent='Error: '+e.message;}
   finally{b.disabled=false;b.textContent='SAVE CUSTOM COMMANDS';}
  };
 }catch(e){content.innerHTML='<div class="section">Error: '+escapeHTML(e.message)+'</div>';}
}

async function renderSuggestions(){
 const content=document.getElementById('content');
 const selected=document.getElementById('serverSelect');
 const guildId=selected.value;
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';
 if(!guildId){content.innerHTML='<div class="section">Please select a server first.</div>';return;}
 content.innerHTML='<div class="section">Loading Suggestions settings...</div>';
 try{
  const response=await fetch('/api/suggestions?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load settings.');
  const makeOptions=(items,current)=>'<option value="">Not selected</option>'+items.map(x=>'<option value="'+escapeHTML(x.id)+'" '+(x.id===current?'selected':'')+'>'+escapeHTML(x.name)+'</option>').join('');
  content.innerHTML=`
   <div class="section">
    <h2>💡 Suggestions Settings</h2>
    <p class="muted">Selected server: ${escapeHTML(server)}</p>
    <label><input id="sugEnabled" type="checkbox" ${data.enabled?'checked':''}> Enable Suggestions</label>
   </div>
   <div class="section">
    <h3>Suggestion Channels</h3>
    <label>Suggestions Channel</label><select id="sugChannel">${makeOptions(data.channels,data.suggestionChannel)}</select>
    <label>Staff Review Channel</label><select id="sugReview">${makeOptions(data.channels,data.reviewChannel)}</select>
    <label>Approved Suggestions Channel</label><select id="sugApproved">${makeOptions(data.channels,data.approvedChannel)}</select>
    <label>Rejected Suggestions Channel</label><select id="sugRejected">${makeOptions(data.channels,data.rejectedChannel)}</select>
   </div>
   <div class="section">
    <h3>Staff Settings</h3>
    <label>Staff Review Role</label><select id="sugRole">${makeOptions(data.roles,data.staffRole)}</select>
    <label>Status Message</label><textarea id="sugMessage" maxlength="1000">${escapeHTML(data.statusMessage)}</textarea>
   </div>
   <div class="section">
    <button id="sugSave" class="primary">SAVE SUGGESTIONS SETTINGS</button>
    <p id="sugStatus" class="muted"></p>
   </div>
   <div class="section">
    <p class="muted">Settings are saved separately for this server. Suggestion submissions, voting and approve/reject actions need bot integration.</p>
   </div>`;
  document.getElementById('sugSave').addEventListener('click',async()=>{
   const button=document.getElementById('sugSave');
   const status=document.getElementById('sugStatus');
   button.disabled=true;button.textContent='SAVING...';
   try{
    const r=await fetch('/api/suggestions',{
     method:'POST',headers:{'Content-Type':'application/json'},
     body:JSON.stringify({
      guildId,
      enabled:document.getElementById('sugEnabled').checked,
      suggestionChannel:document.getElementById('sugChannel').value,
      reviewChannel:document.getElementById('sugReview').value,
      approvedChannel:document.getElementById('sugApproved').value,
      rejectedChannel:document.getElementById('sugRejected').value,
      staffRole:document.getElementById('sugRole').value,
      statusMessage:document.getElementById('sugMessage').value
     })
    });
    const result=await r.json();
    if(!r.ok) throw new Error(result.error||'Save failed.');
    status.textContent='✓ '+result.message;
   }catch(e){status.textContent='Error: '+e.message;}
   finally{button.disabled=false;button.textContent='SAVE SUGGESTIONS SETTINGS';}
  });
 }catch(e){content.innerHTML='<div class="section">Error: '+escapeHTML(e.message)+'</div>';}
}


async function renderServerStats(){
 const content=document.getElementById('content');
 const selected=document.getElementById('serverSelect');
 const guildId=selected.value;
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';
 if(!guildId){content.innerHTML='<div class="section">Please select a server first.</div>';return;}
 content.innerHTML='<div class="section">Loading Server Stats...</div>';
 try{
  const response=await fetch('/api/server-stats?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load settings.');
  content.innerHTML=`
   <div class="section">
    <h2>📊 Server Stats Settings</h2>
    <p class="muted">Selected server: ${escapeHTML(server)}</p>
    <label><input id="ssEnabled" type="checkbox" ${data.enabled?'checked':''}> Enable Server Stats</label>
   </div>
   <div class="section">
    <h3>Stats Category</h3>
    <label>Category Name</label>
    <input id="ssCategory" maxlength="80" value="${escapeHTML(data.categoryName)}">
   </div>
   <div class="section">
    <h3>Counter Names</h3>
    <label>Total Members Counter</label>
    <input id="ssMembers" maxlength="80" value="${escapeHTML(data.memberLabel)}">
    <label>Bots Counter</label>
    <input id="ssBots" maxlength="80" value="${escapeHTML(data.botLabel)}">
    <label>Online Members Counter</label>
    <input id="ssOnline" maxlength="80" value="${escapeHTML(data.onlineLabel)}">
    <label>Voice Members Counter</label>
    <input id="ssVoice" maxlength="80" value="${escapeHTML(data.voiceLabel)}">
   </div>
   <div class="section">
    <h3>Update Settings</h3>
    <label>Update Interval (minutes)</label>
    <input id="ssInterval" type="number" min="1" max="60" value="${data.updateInterval}">
   </div>
   <div class="section">
    <button id="ssSave" class="primary">SAVE SERVER STATS</button>
    <p id="ssStatus" class="muted"></p>
   </div>
   <div class="section">
    <p class="muted">These settings are saved per server. Creating counter channels and automatically updating live counts require bot integration.</p>
   </div>`;
  document.getElementById('ssSave').addEventListener('click',async()=>{
   const button=document.getElementById('ssSave');
   const status=document.getElementById('ssStatus');
   button.disabled=true;button.textContent='SAVING...';
   try{
    const r=await fetch('/api/server-stats',{
     method:'POST',headers:{'Content-Type':'application/json'},
     body:JSON.stringify({
      guildId,
      enabled:document.getElementById('ssEnabled').checked,
      categoryName:document.getElementById('ssCategory').value,
      memberLabel:document.getElementById('ssMembers').value,
      botLabel:document.getElementById('ssBots').value,
      onlineLabel:document.getElementById('ssOnline').value,
      voiceLabel:document.getElementById('ssVoice').value,
      updateInterval:Number(document.getElementById('ssInterval').value)
     })
    });
    const result=await r.json();
    if(!r.ok) throw new Error(result.error||'Save failed.');
    status.textContent='✓ '+result.message;
   }catch(e){status.textContent='Error: '+e.message;}
   finally{button.disabled=false;button.textContent='SAVE SERVER STATS';}
  });
 }catch(e){content.innerHTML='<div class="section">Error: '+escapeHTML(e.message)+'</div>';}
}

async function renderPremium(){
 const content=document.getElementById('content');
 const selected=document.getElementById('serverSelect');
 const guildId=selected.value;
 const server=selected.options[selected.selectedIndex]?.text||'No server selected';

 if(!guildId){
  content.innerHTML='<div class="section">Please select a server first.</div>';
  return;
 }

 content.innerHTML='<div class="section">Loading Premium status...</div>';

 try{
  const response=await fetch('/api/premium?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load Premium status.');

  const active=data.active===true;
  const expiry=data.expiresAt
   ? new Date(data.expiresAt).toLocaleString()
   : 'No expiry recorded';

  content.innerHTML=`
   <div class="section" style="background:linear-gradient(135deg,#211638,#11111b);border:1px solid #7652b5">
    <div style="font-size:34px">👑</div>
    <h2 style="font-size:27px;margin:10px 0">HR GOD PREMIUM</h2>
    <p class="muted">Premium features for your Discord community.</p>
    <div style="display:inline-block;padding:8px 14px;border-radius:20px;background:${active?'#17452e':'#302344'};color:${active?'#a8ffd0':'#d8baff'};font-weight:700">
     PREMIUM STATUS: ${active?'ACTIVE':'INACTIVE'}
    </div>
    <p class="muted" style="margin-top:16px">Server: ${escapeHTML(server)}</p>
    <p class="muted">Expiry: ${escapeHTML(expiry)}</p>
   </div>

   <div class="section">
    <h2>✦ Premium Features</h2>
    <div class="item">🎨 <b>Custom Welcome Banners</b><p class="muted">Personalize your member welcome experience.</p></div>
    <div class="item">⚙️ <b>Advanced Server Controls</b><p class="muted">More tools and customization options.</p></div>
    <div class="item">👑 <b>Premium Server Identity</b><p class="muted">Premium customization for your community.</p></div>
    <div class="item">🛡️ <b>Advanced Protection</b><p class="muted">Additional tools as they become available.</p></div>
   </div>

   <div class="section">
    <h2>✦ Choose Your Plan</h2>
    <div class="item"><h3>30 Days</h3><h2>₹79</h2><p class="muted">One month Premium access</p>
     ${data.isOwner?'<button class="primary planButton" data-days="30">SELECT 30 DAYS</button>':''}
    </div>
    <div class="item"><h3>90 Days</h3><h2>₹199</h2><p class="muted">Three months Premium access</p>
     ${data.isOwner?'<button class="primary planButton" data-days="90">SELECT 90 DAYS</button>':''}
    </div>
    <div class="item" style="border:1px solid #7652b5"><h3>365 Days</h3><h2>₹699</h2><p class="muted">One year Premium access</p>
     ${data.isOwner?'<button class="primary planButton" data-days="365">SELECT 365 DAYS</button>':''}
    </div>
    <p class="muted">Choose a plan, then scan this QR using PhonePe.</p>
   </div>

   <div class="section" style="text-align:center">
    <h2>📱 Scan & Pay with PhonePe</h2>
    <img src="/phonepe-qr.jpg" alt="PhonePe Payment QR"
     style="width:100%;max-width:280px;border-radius:14px;background:white;padding:10px">
    <p class="muted">Scan the same QR for all three Premium plans.</p>
    <p class="muted">Premium activation happens only after payment verification.</p>
   </div>

   ${data.isOwner ? `
    <div class="section" id="premiumReviewPanel">
     <h2>🛡️ PAYMENT VERIFICATION PANEL</h2>
     <p class="muted">Review submitted Premium payment requests.</p>
     <button id="refreshPremiumRequests" class="primary">REFRESH REQUESTS</button>
     <div id="premiumRequestsList" class="item">Loading requests...</div>
    </div>
   ` : ''}

   <div class="section">
    <h2>🎨 Welcome Banner Studio</h2>
    <button id="openBannerStudio" class="primary">OPEN BANNER STUDIO</button>
   </div>

   ${data.isOwner?`
    <div class="section">
     <h2>✦ Owner Controls</h2>
     <p class="muted">Only the Discord server owner can manage Premium for this server.</p>
     ${active?'<button id="deactivatePremium" class="primary">DEACTIVATE PREMIUM</button>':''}
     <p id="premiumMessage" class="muted"></p>
    </div>
   `:''}
  `;

  document.getElementById('openBannerStudio').addEventListener('click',()=>{
   showPage('Welcome');
  });

  async function loadPremiumRequests(){
   const list = document.getElementById('premiumRequestsList');
   if(!list) return;

   list.textContent = 'Loading requests...';

   try{
    const response = await fetch('/api/premium/requests?guildId='+encodeURIComponent(guildId));
    const result = await response.json();
    if(!response.ok) throw new Error(result.error || 'Could not load requests.');

    if(!result.requests.length){
     list.textContent = 'No payment requests found.';
     return;
    }

    list.innerHTML = result.requests.map(r => `
     <div class="item" style="margin-top:12px">
      <h3>${escapeHTML(String(r.planDays))} Days — ₹${escapeHTML(String(r.amount))}</h3>
      <p>Discord Username: <b>${escapeHTML(String(r.username))}</b></p>
      <p>Discord User ID: <b>${escapeHTML(String(r.userId))}</b></p>
      <p>UTR: <b>${escapeHTML(r.utr)}</b></p>
      <p>Status: <b>${escapeHTML(r.status)}</b></p>
      <p class="muted">${new Date(r.submittedAt).toLocaleString()}</p>
      ${r.status === 'PENDING' ? `
       <button class="primary reviewPremium" data-action="approve" data-time="${Number(r.submittedAt)}">APPROVE</button>
       <button class="reviewPremium" data-action="reject" data-time="${Number(r.submittedAt)}">REJECT</button>
      ` : ''}
     </div>
    `).join('');

    list.querySelectorAll('.reviewPremium').forEach(button=>{
     button.addEventListener('click', async ()=>{
      const action = button.dataset.action;
      const submittedAt = Number(button.dataset.time);

      if(!Number.isFinite(submittedAt)) return;
      if(!confirm(action === 'approve'
       ? 'Approve only after independently verifying the payment?'
       : 'Reject this payment request?')) return;

      button.disabled = true;

      try{
       const response = await fetch('/api/premium/review',{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({guildId, action, submittedAt})
       });
       const result = await response.json();
       if(!response.ok) throw new Error(result.error || 'Review failed.');

       alert(result.message);
       await loadPremiumRequests();
       await renderPremium();
      }catch(error){
       alert(error.message);
       button.disabled = false;
      }
     });
    });
   }catch(error){
    list.textContent = error.message;
   }
  }

  const refreshRequests = document.getElementById('refreshPremiumRequests');
  if(refreshRequests){
   refreshRequests.addEventListener('click', loadPremiumRequests);
   loadPremiumRequests();
  }

  async function updatePremium(payload,button){
   const message=document.getElementById('premiumMessage');
   if(button) button.disabled=true;
   if(message) message.textContent='Saving Premium status...';

   try{
    const result=await fetch('/api/premium',{
     method:'POST',
     headers:{'Content-Type':'application/json'},
     body:JSON.stringify({guildId,...payload})
    });
    const saved=await result.json();
    if(!result.ok) throw new Error(saved.error||'Could not save status.');
    await renderPremium();
   }catch(error){
    if(message) message.textContent=error.message;
    if(button) button.disabled=false;
   }
  }

  content.querySelectorAll('.planButton').forEach(button=>{
   button.addEventListener('click',()=>{
    const days = Number(button.dataset.days);
    const plans = {
     30: {name:'30 Days', price:'₹79'},
     90: {name:'90 Days', price:'₹199'},
     365: {name:'365 Days', price:'₹699'}
    };
    const plan = plans[days];
    if(!plan) return;

    content.innerHTML = `
     <div class="section" style="text-align:center">
      <h2>👑 HR GOD PREMIUM PAYMENT</h2>
      <h3>${plan.name} Plan</h3>
      <h1>${plan.price}</h1>
      <p class="muted">Scan this QR using PhonePe.</p>
      <img src="/phonepe-qr.jpg" alt="PhonePe Payment QR"
       style="width:100%;max-width:280px;border-radius:14px;background:white;padding:10px">
      <p class="muted">Premium activates only after payment verification.</p>

      <div style="text-align:left;margin-top:20px">
       <label for="premiumUtr">Transaction ID / UTR</label>
       <input id="premiumUtr" type="text" maxlength="40"
        placeholder="Enter payment reference"
        style="width:100%;padding:12px;margin:10px 0">
       <button id="submitPremiumRequest" class="primary" style="width:100%">
        SUBMIT PAYMENT REQUEST
       </button>
       <p id="paymentRequestMessage" class="muted"></p>
      </div>

      <button id="backToPlans" class="primary">BACK TO PLANS</button>
     </div>
    `;

    document.getElementById('backToPlans').addEventListener('click',()=>{
     renderPremium();
    });

    document.getElementById('submitPremiumRequest').addEventListener('click', async ()=>{
     const input = document.getElementById('premiumUtr');
     const message = document.getElementById('paymentRequestMessage');
     const submit = document.getElementById('submitPremiumRequest');
     const utr = input.value.trim();

     if(!/^[A-Za-z0-9-]{8,40}$/.test(utr)){
      message.textContent = 'Enter a valid transaction reference (8-40 characters).';
      return;
     }

     submit.disabled = true;
     message.textContent = 'Submitting request...';

     try{
      const response = await fetch('/api/premium/request',{
       method:'POST',
       headers:{'Content-Type':'application/json'},
       body:JSON.stringify({guildId, planDays:days, utr})
      });
      const result = await response.json();
      if(!response.ok) throw new Error(result.error || 'Request failed.');

      message.textContent = 'Request submitted. Status: PENDING verification.';
      input.value = '';
     }catch(error){
      message.textContent = error.message;
     }finally{
      submit.disabled = false;
     }
    });
   });
  });

  const deactivate=document.getElementById('deactivatePremium');
  if(deactivate){
   deactivate.addEventListener('click',()=>{
    updatePremium({active:false},deactivate);
   });
  }
 }catch(error){
  content.innerHTML='<div class="section">Premium error: '+escapeHTML(error.message)+'</div>';
 }
}

async function renderOverview(){
 const content=document.getElementById('content');
 const guildId=document.getElementById('serverSelect').value;
 const fallback=document.getElementById('serverSelect').selectedOptions[0]?.text||'No server selected';

 if(!guildId){
  content.innerHTML='<div class="section">Please select a server first.</div>';
  return;
 }

 content.innerHTML='<div class="section">Loading real server information...</div>';

 try{
  const response=await fetch('/api/server-overview?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load server data');

  const icon=data.iconUrl
   ? `<img src="${data.iconUrl}" alt="Server icon" style="width:64px;height:64px;border-radius:18px;object-fit:cover">`
   : '<div style="width:64px;height:64px;border-radius:18px;background:#292238;display:grid;place-items:center;font-size:26px">◆</div>';

  content.innerHTML=`
   <div class="section" style="display:flex;align-items:center;gap:16px;flex-wrap:wrap">
    ${icon}
    <div><h2>${escapeHTML(data.name||fallback)}</h2><p class="muted">Live Discord server overview</p></div>
   </div>
   <div class="cards">
    <div class="card"><small>TOTAL MEMBERS</small><h2>${data.memberCount==null?'—':Number(data.memberCount).toLocaleString()}</h2><small>Approximate Discord count</small></div>
    <div class="card"><small>ONLINE MEMBERS</small><h2>${data.onlineCount==null?'—':Number(data.onlineCount).toLocaleString()}</h2><small>Approximate presence count</small></div>
    <div class="card"><small>AVAILABLE SERVERS</small><h2>${guilds.length}</h2><small>Servers you can manage</small></div>
   </div>
   <div class="section"><h2>HR GOD Control Panel</h2>
    <p class="muted">Your Discord bot management dashboard.</p>
    <div class="item">✓ Discord account connected</div>
    <div class="item">✓ Bot profile connected</div>
    <div class="item">✓ Server information loaded</div>
   </div>`;
 }catch(error){
  content.innerHTML=`<div class="section"><h2>Server information unavailable</h2><p class="muted">${escapeHTML(error.message)}</p></div>`;
 }
}


async function renderModeration(page){
 const content=document.getElementById('content');
 const guildId=document.getElementById('serverSelect').value;

 if(!guildId){
  content.innerHTML='<div class="section">Please select a server first.</div>';
  return;
 }

 content.innerHTML='<div class="section">Loading settings...</div>';

 try{
  const response=await fetch('/api/moderation?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load settings.');

  const options=data.channels.map(c=>
   `<option value="${escapeHTML(c.id)}" ${c.id===data.modlogs?'selected':''}>${escapeHTML('#'+c.name)}</option>`
  ).join('');

  if(page==='Moderation'){
   content.innerHTML=`
    <div class="section">
     <h2>🛡️ Moderation Logs</h2>
     <p class="muted">Choose where moderation activity should be recorded.</p>
     <label class="setting-toggle">
      <span><strong>Moderation Logs</strong><small>Enable or disable moderation log recording</small></span>
      <span class="switch"><input id="modLogsEnabled" type="checkbox" ${data.modlogs?'checked':''}><span class="switch-slider"></span></span>
     </label>
     <label>Moderation Log Channel</label>
     <select id="modLogChannel" ${data.modlogs?'':'disabled'}>
      <option value="">Disabled</option>${options}
     </select>
    </div>
    <div class="section">
     <h2>Moderation Commands</h2>
        <p class="muted">Enable or disable individual commands for this server. Discord permissions still apply.</p>
        <div class="moderation-command-grid">
          ${["warn","warnings","clearwarns","mute","unmute","kick","ban","unban"].map(name => `
            <label class="setting-toggle">
              <span><strong>/${name}</strong><small>Allow this command</small></span>
              <span class="switch"><input id="modCmd_${name}" type="checkbox" ${data.moderationCommands?.[name] !== false ? 'checked' : ''}><span class="switch-slider"></span></span>
            </label>
          `).join('')}
        </div></div>
    <div class="section">
     <button id="saveModeration" class="primary">SAVE MODERATION SETTINGS</button>
     <p id="moderationStatus" class="muted"></p>
    </div>`;
  }else{
   content.innerHTML=`
    <div class="section">
     <h2>⚙️ AutoMod Protection</h2>
     <p class="muted">Control automatic spam detection.</p>
     <label class="setting-toggle">
      <span><strong>Enable AutoMod</strong><small>Automatically detect repeated and spam messages</small></span>
      <span class="switch"><input id="autoModEnabled" type="checkbox" ${data.automodEnabled?'checked':''}><span class="switch-slider"></span></span>
     </label>
     <label>Spam Message Limit</label>
     <select id="spamLimit">
      ${[3,4,5,6,7,8,10,12,15,20].map(n=>
       `<option value="${n}" ${n===data.spamLimit?'selected':''}>${n} messages in 5 seconds</option>`
      ).join('')}
     </select>
     <p class="muted">Repeated messages are also detected (3 repeats).</p>
    </div>
    <div class="section">
     <button id="saveModeration" class="primary">SAVE AUTOMOD SETTINGS</button>
     <p id="moderationStatus" class="muted"></p>
    </div>`;
  }

  const modLogsToggle=document.getElementById('modLogsEnabled');
  if(modLogsToggle){
   const channelSelect=document.getElementById('modLogChannel');
   modLogsToggle.addEventListener('change',()=>{
    channelSelect.disabled=!modLogsToggle.checked;
   });
  }

  document.getElementById('saveModeration').addEventListener('click',async()=>{
   const button=document.getElementById('saveModeration');
   const status=document.getElementById('moderationStatus');
   button.disabled=true;
   button.textContent='SAVING...';
   status.textContent='';

   try{
    const body={guildId};
      const commandNames=["warn","warnings","clearwarns","mute","unmute","kick","ban","unban"];
      body.moderationCommands = page==='Moderation'
        ? Object.fromEntries(commandNames.map(name => [
            name, document.getElementById('modCmd_'+name).checked
          ]))
        : data.moderationCommands;
    if(page==='Moderation'){
     const logsEnabled=document.getElementById('modLogsEnabled').checked;
     const selectedChannel=document.getElementById('modLogChannel').value;
     if(logsEnabled && !selectedChannel){
      status.textContent='Please select a log channel first.';
      return;
     }
     body.modlogs=logsEnabled?selectedChannel:'';
     body.automodEnabled=data.automodEnabled;
     body.spamLimit=data.spamLimit;
    }else{
     body.modlogs=data.modlogs;
     body.automodEnabled=document.getElementById('autoModEnabled').checked;
     body.spamLimit=Number(document.getElementById('spamLimit').value);
    }

    const saved=await fetch('/api/moderation',{
     method:'POST',
     headers:{'Content-Type':'application/json'},
     body:JSON.stringify(body)
    });
    const result=await saved.json();
    if(!saved.ok) throw new Error(result.error||'Save failed.');
    status.textContent='✓ '+result.message;
   }catch(error){
    status.textContent='Error: '+error.message;
   }finally{
    button.disabled=false;
    button.textContent='SAVE '+page.toUpperCase()+' SETTINGS';
   }
  });
 }catch(error){
  content.innerHTML='<div class="section">Error: '+escapeHTML(error.message)+'</div>';
 }
}

async function renderWelcome(){
 const content=document.getElementById('content');
 const guildId=document.getElementById('serverSelect').value;

 if(!guildId){
  content.innerHTML='<div class="section">Please select a server first.</div>';
  return;
 }

 content.innerHTML='<div class="section">Loading Welcome settings...</div>';

 try{
  const response=await fetch('/api/welcome?guildId='+encodeURIComponent(guildId));
  const data=await response.json();
  if(!response.ok) throw new Error(data.error||'Could not load settings.');

  const options=data.channels.map(c=>
   `<option value="${escapeHTML(c.id)}">${escapeHTML('#'+c.name)}</option>`
  ).join('');

  content.innerHTML=`
   <div class="section">
    <h2>✦ Welcome Message</h2>
    <p class="muted">Choose where new members will be welcomed.</p>
    <label>Welcome Channel</label>
    <select id="welcomeChannel" style="width:100%;padding:12px;margin:10px 0 20px;background:#101019;color:white;border:1px solid #333;border-radius:8px">
     <option value="">Disabled</option>${options}
    </select>
    <label>Welcome Message</label>
    <textarea id="welcomeMessage" maxlength="1000" style="width:100%;min-height:110px;padding:12px;margin:10px 0;background:#101019;color:white;border:1px solid #333;border-radius:8px">${escapeHTML(data.welcomeMessage)}</textarea>
    <p class="muted">Variables: {user}, {username}, {server}, {memberCount}</p>
   </div>
   <div class="section">
    <h2>✦ Leave Message</h2>
    <p class="muted">Choose where member departure messages will appear.</p>
    <label>Leave Channel</label>
    <select id="leaveChannel" style="width:100%;padding:12px;margin:10px 0 20px;background:#101019;color:white;border:1px solid #333;border-radius:8px">
     <option value="">Disabled</option>${options}
    </select>
    <label>Leave Message</label>
    <textarea id="leaveMessage" maxlength="1000" style="width:100%;min-height:110px;padding:12px;margin:10px 0;background:#101019;color:white;border:1px solid #333;border-radius:8px">${escapeHTML(data.leaveMessage)}</textarea>
    <p class="muted">Variables: {user}, {username}, {server}, {memberCount}</p>
   </div>
   <div class="section">
    <h2>🎟️ Invite Tracker</h2>
    <p class="muted">Choose which invite details this server displays in Welcome messages.</p>
    <label><input type="checkbox" id="inviteTrackerEnabled"> Enable Invite Tracker</label>
    <br><br>
    <label><input type="checkbox" id="trackTotalInvites"> Show Total Invites</label>
    <br><br>
    <label><input type="checkbox" id="trackActiveInvites"> Show Active Invites</label>
    <br><br>
    <label><input type="checkbox" id="showInviterName"> Show Inviter Name</label>
   </div>
   <div class="section">
    <h2>👑 VIP Welcome Banner Studio</h2>
    <p class="muted">Upload your own welcome banner. PNG, JPG or WEBP · Max 2 MB.</p>
    <input type="file" id="welcomeBannerFile" accept="image/png,image/jpeg,image/webp"
     style="width:100%;padding:12px;background:#101019;color:white;border:1px solid #393950;border-radius:9px">
    <div id="welcomeBannerPreview" style="margin-top:15px;border:1px solid #393950;border-radius:12px;overflow:hidden;background:#101019;min-height:100px;display:grid;place-items:center">
     ${data.welcomeBanner ? `<img src="${escapeHTML(data.welcomeBanner)}" alt="Welcome banner" style="width:100%;display:block">` : '<span class="muted">Your banner preview will appear here</span>'}
    </div>
    <button id="uploadWelcomeBanner" class="primary">UPLOAD BANNER</button>
    <p id="bannerStatus" class="muted"></p>
    <p class="muted">VIP banner customization access will be connected with the Premium system.</p>
   </div>
   <div class="section">
    <h2>Live Preview</h2>
    <div id="welcomePreview" class="item"></div>
    <div id="leavePreview" class="item"></div>
    <button id="saveWelcome" class="primary">SAVE SETTINGS</button>
    <p id="welcomeStatus" class="muted"></p>
   </div>`;

  document.getElementById('welcomeChannel').value=data.welcome;
  document.getElementById('leaveChannel').value=data.leave;
  document.getElementById('inviteTrackerEnabled').checked=data.inviteTrackerEnabled === true;
  document.getElementById('trackTotalInvites').checked=data.trackTotalInvites !== false;
  document.getElementById('trackActiveInvites').checked=data.trackActiveInvites !== false;
  document.getElementById('showInviterName').checked=data.showInviterName !== false;

  const preview=(template)=>String(template)
   .replace(/\{user\}/g,'@NewMember')
   .replace(/\{username\}/g,'NewMember')
   .replace(/\{server\}/g,escapeHTML(document.getElementById('serverSelect').selectedOptions[0]?.text||'Your Server'))
   .replace(/\{memberCount\}/g,'100');

  const updatePreview=()=>{
   document.getElementById('welcomePreview').textContent='Welcome: '+preview(document.getElementById('welcomeMessage').value);
   document.getElementById('leavePreview').textContent='Leave: '+preview(document.getElementById('leaveMessage').value);
  };

  document.getElementById('welcomeMessage').addEventListener('input',updatePreview);
  document.getElementById('leaveMessage').addEventListener('input',updatePreview);
  updatePreview();

  const bannerFile = document.getElementById('welcomeBannerFile');
  const bannerPreview = document.getElementById('welcomeBannerPreview');

  bannerFile.addEventListener('change',()=>{
   const file = bannerFile.files[0];
   if(!file) return;
   if(!['image/png','image/jpeg','image/webp'].includes(file.type)){
    document.getElementById('bannerStatus').textContent='Please choose PNG, JPG or WEBP.';
    bannerFile.value='';
    return;
   }
   if(file.size > 2 * 1024 * 1024){
    document.getElementById('bannerStatus').textContent='Image must be under 2 MB.';
    bannerFile.value='';
    return;
   }
   const reader = new FileReader();
   reader.onload = () => {
    bannerPreview.innerHTML = '';
    const img = document.createElement('img');
    img.src = reader.result;
    img.alt = 'Welcome banner preview';
    img.style.cssText = 'width:100%;display:block';
    bannerPreview.appendChild(img);
   };
   reader.readAsDataURL(file);
   document.getElementById('bannerStatus').textContent='Preview ready. Press Upload Banner to save.';
  });

  document.getElementById('uploadWelcomeBanner').addEventListener('click',async()=>{
   const file = bannerFile.files[0];
   const status = document.getElementById('bannerStatus');
   const button = document.getElementById('uploadWelcomeBanner');
   if(!file){
    status.textContent='Please select an image first.';
    return;
   }
   button.disabled = true;
   button.textContent = 'UPLOADING...';
   try{
    const image = await new Promise((resolve,reject)=>{
     const reader = new FileReader();
     reader.onload = () => resolve(reader.result);
     reader.onerror = () => reject(new Error('Could not read image.'));
     reader.readAsDataURL(file);
    });
    const response = await fetch('/api/welcome/banner',{
     method:'POST',
     headers:{'Content-Type':'application/json'},
     body:JSON.stringify({guildId,image})
    });
    const result = await response.json();
    if(!response.ok) throw new Error(result.error || 'Upload failed.');
    status.textContent='✓ Banner uploaded and saved!';
    bannerFile.value='';
   }catch(error){
    status.textContent='Error: '+error.message;
   }finally{
    button.disabled = false;
    button.textContent = 'UPLOAD BANNER';
   }
  });

  document.getElementById('saveWelcome').addEventListener('click',async()=>{
   const button=document.getElementById('saveWelcome');
   const status=document.getElementById('welcomeStatus');
   button.disabled=true;
   button.textContent='SAVING...';
   status.textContent='';

   try{
    const result=await fetch('/api/welcome',{
     method:'POST',
     headers:{'Content-Type':'application/json'},
     body:JSON.stringify({
      guildId,
      welcome:document.getElementById('welcomeChannel').value,
      leave:document.getElementById('leaveChannel').value,
      welcomeMessage:document.getElementById('welcomeMessage').value,
      leaveMessage:document.getElementById('leaveMessage').value,
      inviteTrackerEnabled:document.getElementById('inviteTrackerEnabled').checked,
      trackTotalInvites:document.getElementById('trackTotalInvites').checked,
      trackActiveInvites:document.getElementById('trackActiveInvites').checked,
      showInviterName:document.getElementById('showInviterName').checked
     })
    });
    const saved=await result.json();
    if(!result.ok) throw new Error(saved.error||'Save failed.');
    status.textContent='✓ '+saved.message;
   }catch(error){
    status.textContent='Error: '+error.message;
   }finally{
    button.disabled=false;
    button.textContent='SAVE SETTINGS';
   }
  });
 }catch(error){
  content.innerHTML='<div class="section">Error: '+escapeHTML(error.message)+'</div>';
 }
}

function escapeHTML(value){
 return String(value).replace(/[&<>"']/g,c=>({
 '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
 }[c]));
}

document.getElementById('menuToggle').addEventListener('click',()=>{
 const menu=document.getElementById('sideMenu');
 const opened=menu.classList.toggle('open');
 document.getElementById('menuToggle').setAttribute('aria-expanded',String(opened));
});

document.querySelectorAll('.nav[data-page]').forEach(b=>{
 b.addEventListener('click',()=>{
  showPage(b.dataset.page);
  document.getElementById('sideMenu').classList.remove('open');
  document.getElementById('menuToggle').setAttribute('aria-expanded','false');
 });
});

async function logout(){
 await fetch('/logout',{method:'POST'});
 localStorage.removeItem('hrGodSelectedGuild');
 localStorage.removeItem('hrGodSelectedGuildName');
 location.reload();
}


// Handle Android/browser Back button safely
if(!window.__hrGodBackHandler){
 window.__hrGodBackHandler=true;
 history.pushState({hrGodDashboard:true},"",location.href);
 window.addEventListener("popstate",()=>{
  const menu=document.getElementById("sideMenu");
  if(menu && menu.classList.contains("open")){
   menu.classList.remove("open");
   document.getElementById("menuToggle").setAttribute("aria-expanded","false");
   history.pushState({hrGodDashboard:true},"",location.href);
   return;
  }
  if(!window.confirm("Do you want to leave the Dashboard?")){
   history.pushState({hrGodDashboard:true},"",location.href);
  }
 });
}

loadDashboard();
