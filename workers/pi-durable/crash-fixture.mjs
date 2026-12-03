// Test subprocess: the parent kills its process group after the unsafe effect.
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { openTurn } from './worker.mjs';
const request=JSON.parse(process.argv[2]);
const faux=fauxProvider({api:'aether-test-faux'});
const models=createModels();models.setProvider(faux.provider);
faux.setResponses([fauxAssistantMessage(fauxToolCall('bash',{
  command:"printf 'effect\\n' >> effect.txt; sleep 2; printf 'orphaned\\n' >> effect.txt",
}),{stopReason:'toolUse'})]);
await openTurn(request,event=>process.stdout.write(JSON.stringify(event)+'\n'),models,undefined,async()=>({allow:true}));
