import { createContext, useContext } from "react";
import {
  prepareJob,
  requestCancel,
  runControl,
  sendApproval,
  sendPreparedJob,
} from "../lib/jobService";

/** Everything the UI does to the outside world, so a preview build can swap in fakes. */
export interface Services {
  prepareJob: typeof prepareJob;
  sendPreparedJob: typeof sendPreparedJob;
  sendApproval: typeof sendApproval;
  requestCancel: typeof requestCancel;
  runControl: typeof runControl;
}

export const realServices: Services = { prepareJob, sendPreparedJob, sendApproval, requestCancel, runControl };

export const ServicesContext = createContext<Services>(realServices);

export function useServices(): Services {
  return useContext(ServicesContext);
}
