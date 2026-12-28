import { DEFAULT_CHAOS, FAST_TIMING } from "@/lib/types";
import { FAULT_CLASSES } from "@/sim/faults";

export { DEFAULT_CHAOS, FAST_TIMING };
export const FAULT_CLASS_LIST = FAULT_CLASSES.map((item) => item.id);
