import type { TakeControlPort } from '../../ports/DesktopControl.js';
import type { Tool } from '../../ports/Tool.js';
import { RequestTakeoverTool, type TakeoverToolOptions } from '../desktop/TakeControlTool.js';

/**
 * The browser's takeover request (F09, S60): the same pause/resume path as
 * `computer.request_takeover`, but the owner's question names the browser and the resumed turn is
 * told the page may have changed. The browser is shown in the desktop viewer, so the owner signs in
 * there and gives it back with the same Give back control.
 */
const BROWSER_TAKEOVER: TakeoverToolOptions = {
  name: 'browser.request_takeover',
  subject: 'browser',
  description:
    'Ask the owner to take over the browser when a sign-in, a CAPTCHA or an unclear page blocks ' +
    'you. They act in the viewer; the turn pauses until they give the browser back.',
};

/** The browser takeover tool; registered only when the driver has a browser and a control service. */
export function browserTakeoverTools(control: TakeControlPort): Tool[] {
  return [new RequestTakeoverTool(control, BROWSER_TAKEOVER)];
}
