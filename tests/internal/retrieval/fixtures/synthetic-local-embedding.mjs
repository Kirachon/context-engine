import fs from 'node:fs'; import path from 'node:path'; import {createHash} from 'node:crypto';
const modelPath=process.argv[2]; fs.mkdirSync(path.join(modelPath,'onnx'),{recursive:true});
const cat=(...parts)=>Buffer.concat(parts.flat());
function varint(v){let n=BigInt.asUintN(64,BigInt(v)),a=[];while(n>127n){a.push(Number((n&127n)|128n));n>>=7n;}a.push(Number(n));return Buffer.from(a);}
const int=(f,v)=>cat(varint(f*8),varint(v));
const msg=(f,...v)=>{const b=cat(...v);return cat(varint(f*8+2),varint(b.length),b);};
const str=(f,v)=>msg(f,Buffer.from(v));
const tensor=(name,dims,dataType,raw)=>cat(...dims.map(d=>int(1,d)),int(2,dataType),str(8,name),
  ...(process.argv.includes('--external') && name==='weights' ? [msg(13,str(1,'location'),str(2,'outside.bin')),int(14,1)] : [msg(9,raw)]));
const axis=Buffer.alloc(8);axis.writeBigInt64LE(-1n);
const ones=Buffer.alloc(16*4);for(let i=0;i<16;i++)ones.writeFloatLE(i+1,i*4);
const attr=cat(str(1,'to'),int(3,1),int(20,2));
const node=(op,inputs,outputs,attributes=[])=>cat(...inputs.map(v=>str(1,v)),...outputs.map(v=>str(2,v)),str(4,op),...attributes.map(a=>msg(5,a)));
function info(name,kind,shape){const dimensions=cat(...shape.map(d=>msg(1,typeof d==='string'?str(2,d):int(1,d))));return cat(str(1,name),msg(2,msg(1,int(1,kind),msg(2,dimensions))));}
const graph=cat(msg(1,node('Cast',['input_ids'],['float_ids'],[attr])),msg(1,node('Unsqueeze',['float_ids','axis'],['expanded'])),msg(1,node('Mul',['expanded','weights'],['last_hidden_state'])),str(2,'synthetic'),msg(5,tensor('axis',[1],7,axis)),msg(5,tensor('weights',[16],1,ones)),msg(11,info('input_ids',7,['batch','sequence'])),msg(12,info('last_hidden_state',1,['batch','sequence',16])));
const model=cat(int(1,8),str(2,'synthetic-fixture-not-learned'),msg(7,graph),msg(8,int(2,13)));
fs.writeFileSync(path.join(modelPath,'onnx/model.onnx'),model);
const vocab={'[PAD]':0,'[UNK]':1,'[CLS]':2,'[SEP]':3,'[MASK]':4,hello:5,world:6,context:7,engine:8,embedding:9,probe:10};
const config={model_type:'bert',architectures:['BertModel'],hidden_size:16,num_hidden_layers:1,num_attention_heads:1,intermediate_size:16,vocab_size:Object.keys(vocab).length,max_position_embeddings:64,pad_token_id:0};
const tokenizer={version:'1.0',truncation:null,padding:null,added_tokens:Object.keys(vocab).slice(0,5).map((content,id)=>({id,content,single_word:false,lstrip:false,rstrip:false,normalized:false,special:true})),normalizer:{type:'BertNormalizer',clean_text:true,handle_chinese_chars:true,strip_accents:null,lowercase:true},pre_tokenizer:{type:'BertPreTokenizer'},post_processor:{type:'BertProcessing',sep:['[SEP]',3],cls:['[CLS]',2]},decoder:{type:'WordPiece',prefix:'##',cleanup:true},model:{type:'WordPiece',unk_token:'[UNK]',continuing_subword_prefix:'##',max_input_chars_per_word:100,vocab}};
const tc={tokenizer_class:'BertTokenizer',model_max_length:64,pad_token:'[PAD]',unk_token:'[UNK]',cls_token:'[CLS]',sep_token:'[SEP]',mask_token:'[MASK]',do_lower_case:true};
for(const [n,v] of [['config.json',config],['tokenizer.json',tokenizer],['tokenizer_config.json',tc]])fs.writeFileSync(path.join(modelPath,n),JSON.stringify(v));
const files=['config.json','tokenizer.json','tokenizer_config.json','onnx/model.onnx'].map(p=>{const bytes=fs.readFileSync(path.join(modelPath,p));return {path:p,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}})
fs.writeFileSync(path.join(modelPath,'manifest.json'),JSON.stringify({version:1,modelId:'Xenova/synthetic-fixture',revision:'a'.repeat(40),vectorDimension:16,dtype:'fp32',files},null,2));
