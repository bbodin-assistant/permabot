const assert = require("node:assert/strict");
const test = require("node:test");
const { createSettingsHtml } = require("../out/webview/html");

function createPage(config) {
  const html = createSettingsHtml(config);
  const scriptStart = html.indexOf(">", html.indexOf("<script")) + 1;
  const scriptEnd = html.indexOf("</script>", scriptStart);
  const script = html.slice(scriptStart, scriptEnd);
  assert.ok(script, "settings script exists");
  assert.doesNotThrow(() => new Function(script), "generated settings script must parse");

  class Element {
    constructor(id) { this.id=id; this.value=""; this.textContent=""; this.disabled=false; this.listeners={}; this.options=[]; this._innerHTML=""; }
    addEventListener(type, callback) { this.listeners[type]=callback; }
    set innerHTML(markup) {
      this._innerHTML=markup;
      this.options=[...markup.matchAll(/<option value="([^"]*)">/g)].map(match=>({value:match[1]}));
      if(this.options.length && !this.options.some(option=>option.value===this.value)) this.value=this.options[0].value;
    }
    get innerHTML() { return this._innerHTML; }
  }
  const elements = new Map();
  const document = { getElementById(id) { if(!elements.has(id)) elements.set(id,new Element(id)); return elements.get(id); } };
  const posted=[];
  let messageHandler;
  const window = { addEventListener(type,callback) { if(type==="message") messageHandler=callback; } };
  const api = { postMessage(message) { posted.push(message); } };
  new Function("acquireVsCodeApi","document","window",script)(()=>api,document,window);
  return {elements,posted,send(data){messageHandler({data});}};
}

test("settings initialize the preview from the existing configuration and refresh on click", () => {
  const config = {
    provider:"openai-compatible",baseUrl:"https://models.example.test/v1",model:"coder-large",
    apiKeyEnv:"PERMABOT_API_KEY",temperature:0.2,maxTokens:16384,requestTimeoutMs:120000,reasoningEffort:"high"
  };
  const page=createPage(config);
  const preview=page.elements.get("json").value;
  for(const [key,value] of Object.entries(config)) assert.ok(preview.includes('"'+key+'": '+JSON.stringify(value)), "preview includes "+key);
  assert.equal(page.elements.get("model").value,"coder-large");
  assert.equal(page.posted[0].type,"refreshModels");
  assert.equal(page.posted[0].config.baseUrl,config.baseUrl);

  page.elements.get("baseUrl").value="https://other.example.test/v1";
  page.elements.get("refresh").onclick();
  assert.equal(page.posted.at(-1).type,"refreshModels");
  assert.equal(page.posted.at(-1).config.baseUrl,"https://other.example.test/v1");
});

test("model discovery populates choices and model capabilities; failure retains current model", () => {
  const config = {
    provider:"openai-compatible",baseUrl:"http://localhost:8000/v1",model:"configured-model",
    apiKeyEnv:"PERMABOT_API_KEY",temperature:0.2,maxTokens:8192,requestTimeoutMs:120000,reasoningEffort:"high"
  };
  const page=createPage(config);
  page.send({type:"models",requestId:1,selected:"configured-model",models:["configured-model","other-model"],baseUrl:config.baseUrl});
  assert.equal(page.elements.get("model").value,"configured-model");
  assert.ok(page.posted.some(message=>message.type==="selectModel"&&message.model==="configured-model"));
  page.send({type:"modelDetails",requestId:1,model:"configured-model",source:"GET /v1/models/{id}",contextTokens:65536,capabilities:["tools","reasoning"],supportedParameters:["temperature","reasoning_effort"],supportsReasoning:true});
  assert.match(page.elements.get("modelInfo").textContent,/65,536 tokens/);
  page.send({type:"modelDetails",requestId:1,model:"configured-model",source:"POST /api/show",contextTokens:65536,modelMetadata:{architecture:"gemma3",family:"gemma",parameterSize:"27B",quantization:"Q4_K_M",format:"gguf",embeddingLength:5376,blockCount:62},capabilities:["tools","reasoning"],supportedParameters:["temperature","reasoning_effort"],supportsReasoning:true});
  assert.match(page.elements.get("modelInfo").textContent,/Architecture: gemma3/);
  assert.match(page.elements.get("modelInfo").textContent,/Parameter size: 27B/);
  assert.match(page.elements.get("modelInfo").textContent,/Quantization: Q4_K_M/);
  assert.match(page.elements.get("modelInfo").textContent,/tools, reasoning/);
  assert.match(page.elements.get("modelInfo").textContent,/temperature, reasoning_effort/);

  const failed=createPage(config);
  failed.send({type:"modelsError",requestId:1,selected:"configured-model",message:"Connection refused"});
  assert.equal(failed.elements.get("model").value,"configured-model");
  assert.deepEqual(failed.elements.get("model").options.map(option=>option.value),["configured-model"]);
  assert.match(failed.elements.get("refreshStatus").textContent,/configured model retained/);
});
