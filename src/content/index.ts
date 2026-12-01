import { ChatDriver } from "./chat-driver";

const driver = new ChatDriver();
driver.start();
window.addEventListener("pagehide", () => driver.stop(), { once: true });
