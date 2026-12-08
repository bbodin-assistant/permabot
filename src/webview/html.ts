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
      <label>Request timeout (ms)<input id="requestTimeoutMs" type="number" min="1000" step="1000"></label>
      </div><h2>JSON preview</h2><textarea id="json" spellcheck="false" readonly aria-label="Configuration JSON"></textarea>
      <p class="hint">The preview is read-only. Use the fields above to edit the configuration.</p><div id="error" class="error"></div><button id="save">Save configuration</button><button id="cancel" type="button">Close</button>
      <script nonce="${nonce}">const vscode=acquireVsCodeApi();const initial=${initial};const ids=["provider","baseUrl","model","apiKeyEnv","temperature","maxTokens","requestTimeoutMs"];
      for(const id of ids)document.getElementById(id).value=initial[id]??"";
      function value(){return {provider:document.getElementById("provider").value,baseUrl:document.getElementById("baseUrl").value.trim(),model:document.getElementById("model").value.trim(),apiKeyEnv:document.getElementById("apiKeyEnv").value.trim(),temperature:Number(document.getElementById("temperature").value),maxTokens:Number(document.getElementById("maxTokens").value),requestTimeoutMs:Number(document.getElementById("requestTimeoutMs").value)}}
      function preview(){document.getElementById("json").value=JSON.stringify(value(),null,2)}ids.forEach(id=>document.getElementById(id).addEventListener("input",preview));preview();
      document.getElementById("save").onclick=()=>{document.getElementById("error").textContent="";vscode.postMessage({type:"save",config:value()})};
      document.getElementById("cancel").onclick=()=>vscode.postMessage({type:"close"});
      window.addEventListener("message",e=>{if(e.data.type==="saved"){document.getElementById("error").textContent="Saved."; }if(e.data.type==="error")document.getElementById("error").textContent=e.data.message;});
      </script></body></html>`;
  }

export function createChatHtml(): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    return String.raw`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"><meta name="viewport" content="width=device-width, initial-scale=1"><style nonce="${nonce}">
      body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:10px}#messages{display:flex;flex-direction:column;gap:10px}.message{white-space:pre-wrap;overflow-wrap:anywhere}.thinking,.status{color:var(--vscode-descriptionForeground);font-size:.92em}.user{font-weight:600}.pending{border:1px solid var(--vscode-panel-border);padding:10px;margin:12px 0;border-radius:4px}.diff,pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--vscode-textCodeBlock-background);padding:8px;max-height:300px;overflow:auto}.actions{display:flex;gap:8px;margin-top:8px}button{color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;padding:5px 10px;cursor:pointer}button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}textarea{box-sizing:border-box;width:100%;min-height:70px;margin-top:12px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);padding:8px}#send{margin-top:6px}</style></head><body>
      <div id="messages"></div><div id="pending"></div><textarea id="prompt" placeholder="Ask Permabot to work in this workspace…"></textarea><div class="actions"><button id="send">Send</button><button class="secondary" id="cancel">Cancel</button></div>
      <script nonce="${nonce}">
      const vscode=acquireVsCodeApi();let state={};
      const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
      const md=s=>esc(s).replace(/\x60\x60\x60([\w-]*)\n([\s\S]*?)\x60\x60\x60/g,'<pre><code>$2</code></pre>').replace(/^### (.+)$/gm,'<h3>$1</h3>').replace(/^## (.+)$/gm,'<h2>$1</h2>').replace(/^# (.+)$/gm,'<h1>$1</h1>').replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>').replace(/\x60([^\x60]+)\x60/g,'<code>$1</code>').replace(/\n/g,'<br>');
      function render(s){state=s;document.getElementById("messages").innerHTML=(s.messages||[]).map(m=>'<div class="message '+esc(m.kind)+'">'+(m.kind==="final"?md(m.text):esc(m.text))+'</div>').join("");
      const pendingChanges=(s.pendingChanges||[]).filter(x=>x.status==="pending");
      document.getElementById("pending").innerHTML=(pendingChanges.length?'<div class="actions"><button data-action="acceptAll">Accept all changes</button><button class="secondary" data-action="rejectAll">Reject all changes</button></div>': '')+[...pendingChanges.map(x=>'<section class="pending"><b>'+esc(x.operation)+' '+esc(x.path)+'</b><pre class="diff">'+esc(x.diff)+'</pre><div class="actions"><button data-action="accept" data-id="'+esc(x.id)+'">Accept</button><button class="secondary" data-action="reject" data-id="'+esc(x.id)+'">Reject</button></div></section>'),...(s.pendingCommands||[]).filter(x=>x.status==="pending").map(x=>'<section class="pending"><b>Pending command</b><pre>'+esc(x.command)+'</pre><div>'+esc(x.explanation||"")+'</div><div class="actions"><button data-action="run" data-id="'+esc(x.id)+'">Run</button><button class="secondary" data-action="rejectCommand" data-id="'+esc(x.id)+'">Reject</button></div></section>')].join("");}
      document.getElementById("send").onclick=()=>{const p=document.getElementById("prompt");if(p.value.trim()){vscode.postMessage({type:"submit",prompt:p.value});p.value="";}};
      document.getElementById("prompt").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();document.getElementById("send").click();}});
      document.getElementById("cancel").onclick=()=>vscode.postMessage({type:"cancel"});
      document.getElementById("pending").onclick=e=>{const b=e.target.closest("button[data-action]");if(b)vscode.postMessage({type:b.dataset.action,id:b.dataset.id});};
      window.addEventListener("message",e=>{if(e.data.type==="state")render(e.data.state);});
      </script></body></html>`;
  }

export function createTerminalHtml(): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"><style nonce="${nonce}">body{font-family:var(--vscode-editor-font-family);color:var(--vscode-foreground);padding:12px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--vscode-textCodeBlock-background);padding:10px}.status{color:var(--vscode-descriptionForeground)}</style></head><body><h3>Permabot Terminal</h3><button id="stop">Stop current command</button><div id="runs"></div><script nonce="${nonce}">const vscode=acquireVsCodeApi();document.getElementById("stop").onclick=()=>vscode.postMessage({type:"stop"});const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));window.addEventListener("message",e=>{if(e.data.type==="state")document.getElementById("runs").innerHTML=e.data.runs.map(r=>'<h4>'+esc(r.command)+' — '+esc(r.status)+' (exit '+esc(r.exitCode)+')</h4><pre>'+esc(r.output)+'</pre>').join("");});</script></body></html>`;
  }
