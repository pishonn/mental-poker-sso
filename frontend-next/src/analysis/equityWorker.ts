import { calculateEquity, type EquityInput } from "./equity";

self.onmessage = ({ data }: MessageEvent<EquityInput>) => {
  self.postMessage(calculateEquity(data));
};
