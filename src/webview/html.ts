import * as crypto from "node:crypto";
import type { Config } from "../config/config";

export function createSettingsHtml(config: Config): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const initial = JSON.stringify(config).replace(/</g, "\\u003c");
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"><meta name="viewport" content="width=device-width, initial-scale=1"><style nonce="${nonce}">
      body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:24px;max-width:900px;margin:auto}
      h1{font-size:1.5em}p,.hint{color:var(--vscode-descriptionForeground)}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px}
      label{display:flex;flex-direction:column;gap:6px;font-weight:600}input,select{box-sizing:border-box;width:100%;padding:8px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border)}
      textarea{box-sizing:border-box;width:100%;min-height:220px;padding:10px;color:var(--vscode-editor-foreground);background:var(--vscode-editor-background);border:1px solid var(--vscode-panel-border);font-family:var(--vscode-editor-font-family)}
      button{margin:14px 8px 0 0;padding:8px 14px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;cursor:pointer}.error{color:var(--vscode-errorForeground);white-space:pre-wrap}
      </style></head><body><h1>Permabot Settings</h1><p>Edit the connection and generation settings. The JSON preview updates as you change fields.</p>
      <div class="grid">
      <label>Provider<select id="provider"><option value="openai-compatible">OpenAI-compatible</option></select></label>
      <label>Base URL<input id="baseUrl" type="url" placeholder="http://localhost:8000/v1"></label>
      <label>Model<input id="model" placeholder="Model identifier"></label>
      <label>API key environment variable<input id="apiKeyEnv" placeholder="PERMABOT_API_KEY"></label>
      <label>Temperature<input id="temperature" type="number" min="0" max="2" step="0.1"></label>
      <label>Maximum tokens<input id="maxTokens" type="number" min="1" step="1"></label>
      <label>Request timeout (ms)<input id="requestTimeoutMs" type="number" min="1000" step="1000"></label>\n      <label>Reasoning effort<select id="reasoningEffort"><option value="high">High (default)</option><option value="medium">Medium</option><option value="low">Low</option></select></label>
      </div><h2>JSON preview</h2><textarea id="json" spellcheck="false" readonly aria-label="Configuration JSON"></textarea>
      <p class="hint">The preview is read-only. Use the fields above to edit the configuration.</p><div id="error" class="error"></div><button id="save">Save configuration</button><button id="cancel" type="button">Close</button>
      <script nonce="${nonce}">const vscode=acquireVsCodeApi();const initial=${initial};const ids=["provider","baseUrl","model","apiKeyEnv","temperature","maxTokens","requestTimeoutMs","reasoningEffort"];
      for(const id of ids)document.getElementById(id).value=initial[id]??"";
      function value(){return {provider:document.getElementById("provider").value,baseUrl:document.getElementById("baseUrl").value.trim(),model:document.getElementById("model").value.trim(),apiKeyEnv:document.getElementById("apiKeyEnv").value.trim(),temperature:Number(document.getElementById("temperature").value),maxTokens:Number(document.getElementById("maxTokens").value),requestTimeoutMs:Number(document.getElementById("requestTimeoutMs").value),reasoningEffort:document.getElementById("reasoningEffort").value}}
      function preview(){document.getElementById("json").value=JSON.stringify(value(),null,2)}ids.forEach(id=>document.getElementById(id).addEventListener("input",preview));preview();
      document.getElementById("save").onclick=()=>{document.getElementById("error").textContent="";vscode.postMessage({type:"save",config:value()})};
      document.getElementById("cancel").onclick=()=>vscode.postMessage({type:"close"});
      window.addEventListener("message",e=>{if(e.data.type==="saved"){document.getElementById("error").textContent="Saved."; }if(e.data.type==="error")document.getElementById("error").textContent=e.data.message;});
      </script></body></html>`;
  }

export function createChatHtml(): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    return String.raw`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"><meta name="viewport" content="width=device-width, initial-scale=1"><style nonce="${nonce}">
      *{box-sizing:border-box}html,body{height:100%;margin:0;overflow:hidden}body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);display:flex;flex-direction:column;padding:8px;gap:8px}
      #topbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-shrink:0;position:relative;min-height:28px}#status{font-size:.9em;color:var(--vscode-descriptionForeground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#menuWrap{position:relative;flex-shrink:0}
      button{color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;padding:5px 10px;cursor:pointer;border-radius:3px}button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}#more{font-weight:700;min-width:30px;padding:3px 8px;font-size:16px;line-height:20px}#menu{display:none;position:absolute;right:0;top:calc(100% + 5px);z-index:20;min-width:170px;padding:4px;background:var(--vscode-menu-background);border:1px solid var(--vscode-menu-border);box-shadow:0 4px 12px #0005;border-radius:4px}#menu.open{display:block}#menu button{display:block;width:100%;text-align:left;background:transparent;color:var(--vscode-menu-foreground);padding:8px}#menu button:hover{background:var(--vscode-menu-selectionBackground);color:var(--vscode-menu-selectionForeground)}
      #sessionbar{display:flex;gap:6px;flex-shrink:0}#sessionbar select{flex:1;min-width:0;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);padding:4px}#conversation{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding-right:2px}#messages{display:flex;flex-direction:column;gap:10px}.message{white-space:pre-wrap;overflow-wrap:anywhere}.messageTime,time{display:block;font-size:.72em;color:var(--vscode-descriptionForeground);margin-top:3px}.final{line-height:1.45}.thinking{color:var(--vscode-descriptionForeground);font-size:.92em;border-left:2px solid var(--vscode-textLink-foreground);padding-left:8px}.thinking summary{cursor:pointer;user-select:none;color:var(--vscode-textLink-foreground)}.thinking-body{white-space:pre-wrap;overflow-wrap:anywhere;margin-top:6px;color:var(--vscode-foreground)}.statusMessage{color:var(--vscode-descriptionForeground);font-size:.9em}.user{font-weight:600}
      .pending{border:1px solid var(--vscode-panel-border);padding:10px;margin:12px 0;border-radius:4px}.diff,pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--vscode-textCodeBlock-background);padding:8px;max-height:300px;overflow:auto}.actions{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap}
      #composer{flex-shrink:0;border-top:1px solid var(--vscode-panel-border);padding-top:8px;background:var(--vscode-sideBar-background)}textarea{display:block;width:100%;min-height:62px;max-height:180px;resize:vertical;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);padding:8px;font:inherit}#composerActions{display:flex;gap:8px;margin-top:6px}
      </style></head><body><header id="topbar"><div id="status" role="status" aria-live="polite">Ready</div><div id="menuWrap"><button id="more" type="button" aria-label="More actions" aria-expanded="false">...</button><div id="menu" role="menu"><button type="button" data-menu="settings" role="menuitem">Settings</button><button type="button" data-menu="updates" role="menuitem">Check for Updates</button></div></div></header>
      <nav id="sessionbar"><select id="sessions" aria-label="Chat sessions"></select><button class="secondary" id="newSession" title="New session">+</button><button class="secondary" id="renameSession" title="Rename session">Rename</button><button class="secondary" id="deleteSession" title="Delete session">Delete</button></nav>
      <main id="conversation"><div id="messages"></div><div id="pending"></div></main>
      <footer id="composer"><textarea id="prompt" placeholder="Ask Permabot to work in this workspace…" aria-label="Prompt"></textarea><div id="composerActions"><button id="send">Send</button><button class="secondary" id="cancel">Cancel</button></div></footer>
      <script nonce="${nonce}">
      const vscode=acquireVsCodeApi();let state={};vscode.postMessage({type:"ready"});
      const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
      const md=s=>esc(s).replace(/\x60\x60\x60([\w-]*)\n([\s\S]*?)\x60\x60\x60/g,'<pre><code>$2</code></pre>').replace(/^### (.+)$/gm,'<h3>$1</h3>').replace(/^## (.+)$/gm,'<h2>$1</h2>').replace(/^# (.+)$/gm,'<h1>$1</h1>').replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>').replace(/\x60([^\x60]+)\x60/g,'<code>$1</code>').replace(/\n/g,'<br>');
      function render(s){state=s;document.getElementById("status").textContent=s.statusText||"Ready";document.getElementById("messages").innerHTML=(s.messages||[]).map(m=>m.kind==="thinking" ? '<details class="thinking"><summary>Model notes — click to expand</summary><div class="thinking-body">'+esc(m.text)+'</div></details>' : '<div class="message '+(m.kind==="status"?'statusMessage':esc(m.kind))+'">'+(m.kind==="final"?md(m.text):esc(m.text))+'</div>').join("");
      const pendingChanges=(s.pendingChanges||[]).filter(x=>x.status==="pending");
      document.getElementById("pending").innerHTML=(pendingChanges.length?'<div class="actions"><button data-action="acceptAll">Accept all changes</button><button class="secondary" data-action="rejectAll">Reject all changes</button></div>': '')+[...pendingChanges.map(x=>'<section class="pending"><b>'+esc(x.operation)+' '+esc(x.path)+'</b><pre class="diff">'+esc(x.diff)+'</pre><div class="actions"><button data-action="accept" data-id="'+esc(x.id)+'">Accept</button><button class="secondary" data-action="reject" data-id="'+esc(x.id)+'">Reject</button></div></section>'),...(s.pendingCommands||[]).filter(x=>x.status==="pending").map(x=>'<section class="pending"><b>Pending command</b><pre>'+esc(x.command)+'</pre><div>'+esc(x.explanation||"")+'</div><div class="actions"><button data-action="run" data-id="'+esc(x.id)+'">Run</button><button class="secondary" data-action="rejectCommand" data-id="'+esc(x.id)+'">Reject</button></div></section>')].join("");}
      document.getElementById("sessions").onchange=e=>vscode.postMessage({type:"switchSession",id:e.target.value});
      document.getElementById("newSession").onclick=()=>vscode.postMessage({type:"newSession"});
      document.getElementById("renameSession").onclick=()=>{const name=prompt("Session name");if(name&&name.trim())vscode.postMessage({type:"renameSession",title:name.trim()});};
      document.getElementById("deleteSession").onclick=()=>{if(confirm("Delete this session and its history?"))vscode.postMessage({type:"deleteSession"});};
      document.getElementById("send").onclick=()=>{const p=document.getElementById("prompt");if(p.value.trim()){vscode.postMessage({type:"submit",prompt:p.value});p.value="";p.focus();}};
      document.getElementById("prompt").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();document.getElementById("send").click();}});
      document.getElementById("cancel").onclick=()=>vscode.postMessage({type:"cancel"});
      document.getElementById("pending").onclick=e=>{const b=e.target.closest("button[data-action]");if(b)vscode.postMessage({type:b.dataset.action,id:b.dataset.id});};
      const more=document.getElementById("more"),menu=document.getElementById("menu");more.onclick=()=>{const open=menu.classList.toggle("open");more.setAttribute("aria-expanded",String(open));};
      menu.onclick=e=>{const b=e.target.closest("button[data-menu]");if(!b)return;menu.classList.remove("open");more.setAttribute("aria-expanded","false");vscode.postMessage({type:b.dataset.menu});};
      document.addEventListener("click",e=>{if(!document.getElementById("menuWrap").contains(e.target)){menu.classList.remove("open");more.setAttribute("aria-expanded","false");}});
      window.addEventListener("message",e=>{if(e.data.type==="state"){const area=document.getElementById("conversation");const atBottom=area.scrollHeight-area.scrollTop-area.clientHeight<80;render(e.data.state);if(atBottom)area.scrollTop=area.scrollHeight;}});
      </script></body></html>`;
  }

export function createTerminalHtml(): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"><style nonce="${nonce}">body{font-family:var(--vscode-editor-font-family);color:var(--vscode-foreground);padding:12px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--vscode-textCodeBlock-background);padding:10px}.status{color:var(--vscode-descriptionForeground)}</style></head><body><h3>Permabot Terminal</h3><button id="stop">Stop current command</button><div id="runs"></div><script nonce="${nonce}">const vscode=acquireVsCodeApi();document.getElementById("stop").onclick=()=>vscode.postMessage({type:"stop"});const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));window.addEventListener("message",e=>{if(e.data.type==="state")document.getElementById("runs").innerHTML=e.data.runs.map(r=>'<h4>'+esc(r.command)+' — '+esc(r.status)+' (exit '+esc(r.exitCode)+')</h4><pre>'+esc(r.output)+'</pre>').join("");});</script></body></html>`;
  }
