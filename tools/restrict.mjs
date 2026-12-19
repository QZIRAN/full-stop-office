import fs from 'node:fs';
import {createHash} from 'node:crypto';
const tree=JSON.parse(fs.readFileSync('tree.json'));
if(tree.sha!=='178ebfa7921efe94b85e6b59d42000db334ea3f8'||tree.truncated) throw Error('tag');
process.chdir('inngest-1.58.0');
let checked=0;
for(const {path,sha,type} of tree.tree){
 if(type!=='blob'||!(/^(pkg|cmd|vendor|internal)\//.test(path)||/^go\./.test(path)))continue;
 const b=fs.readFileSync(path);
 if(createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex')!==sha)throw Error(path);
 checked++;
}
console.log(checked,'blobs matched');
for(const f of ['pkg/connect/grpc/grpc.go','pkg/connect/service.go','pkg/devserver/ports.go']){
 const orig=fs.readFileSync(f,'utf8');
 const mod=orig.replaceAll('fmt.Sprintf(":%d",','fmt.Sprintf("127.0.0.1:%d",').replace('net.JoinHostPort(addr,','net.JoinHostPort("127.0.0.1",');
 if(orig===mod)throw Error(f);
 fs.writeFileSync(f,mod);
}
