import { spawn } from 'node:child_process';
const owner=Number(process.env.AETHER_DURABLE_OWNER_PID);
if (!Number.isSafeInteger(owner) || owner<=1) throw new Error('missing worker owner');
const child=spawn('/bin/bash',process.argv.slice(2),{stdio:'inherit'});
// Tools get their own group from NodeExecutionEnv. If the worker is killed,
// that group must not keep producing side effects behind a recovered task.
const timer=setInterval(()=>{
  try {process.kill(owner,0);} catch(error) {
    if(error.code==='ESRCH') process.kill(-process.pid,'SIGKILL');
  }
},100);
child.once('error',()=>{clearInterval(timer);process.exitCode=127;});
child.once('exit',(code,signal)=>{clearInterval(timer);if(signal) process.kill(process.pid,signal);else process.exitCode=code ?? 1;});
