import { Injectable } from '@nestjs/common';
import { ModerationResult, ScriptProvider, ScriptRequest, ScriptResult } from './script.provider';

@Injectable()
export class MockScriptProvider implements ScriptProvider {
  readonly name = 'mock';
  async draftScript(req: ScriptRequest): Promise<ScriptResult> {
    const n = req.childName;
    return {
      script: `Բարև, սիրելի ${n}։ Ես Ձմեռ պապն եմ։ Շատ հպարտ եմ քեզնով։ Թող նոր տարին քեզ ուրախություն և ջերմություն բերի։ Շնորհավոր Նոր տարի և Սուրբ Ծնունդ, ${n} ջան։`,
      warnings: [],
    };
  }
  async transliterateName(name: string) {
    return { armenian: name, confident: true };
  }
  async moderate(text: string): Promise<ModerationResult> {
    return /\d{7,}/.test(text) ? { allowed: false, reasons: ['PHONE_NUMBER'] } : { allowed: true, reasons: [] };
  }
}
