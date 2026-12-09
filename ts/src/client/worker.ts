import { bytes } from "../bytes";
import { inspect, parse, parseWorkbook } from "../parse/index";
import type {
  EncodeInput,
  EncodeOptions,
  ParseOptions,
  WorkbookEncodeInput,
  WorkbookParseOptions,
} from "../types";
import { bytes as bytesWorkbook } from "../workbook";

interface ClientWorkerReq {
  id: number;
  op: "inspect" | "parse" | "parseWorkbook" | "bytes" | "bytesWorkbook";
  payload: Uint8Array | EncodeInput | WorkbookEncodeInput;
  options?: ParseOptions | WorkbookParseOptions | EncodeOptions;
}

interface WorkerGlobal {
  onmessage: ((event: MessageEvent<ClientWorkerReq>) => void) | null;
  postMessage: (message: unknown, transfer?: Array<Transferable>) => void;
}

declare const self: WorkerGlobal;

self.onmessage = (event: MessageEvent<ClientWorkerReq>) => {
  const req = event.data;
  try {
    if (req.op === "inspect") {
      const result = inspect(req.payload as Uint8Array, req.options as ParseOptions);
      self.postMessage({ id: req.id, ok: true, result });
    } else if (req.op === "parse") {
      const result = parse(req.payload as Uint8Array, req.options as ParseOptions);
      self.postMessage({ id: req.id, ok: true, result });
    } else if (req.op === "parseWorkbook") {
      const result = parseWorkbook(req.payload as Uint8Array, req.options as WorkbookParseOptions);
      self.postMessage({ id: req.id, ok: true, result });
    } else if (req.op === "bytesWorkbook") {
      const out = bytesWorkbook(req.payload as WorkbookEncodeInput, req.options);
      self.postMessage({ id: req.id, ok: true, result: out }, [out.buffer as ArrayBuffer]);
    } else {
      const out = bytes(req.payload as EncodeInput, req.options);
      self.postMessage({ id: req.id, ok: true, result: out }, [out.buffer as ArrayBuffer]);
    }
  } catch (error) {
    self.postMessage({
      id: req.id,
      ok: false,
      error: error instanceof Error ? { name: error.name, message: error.message } : String(error),
    });
  }
};
