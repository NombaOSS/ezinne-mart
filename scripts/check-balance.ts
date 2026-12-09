import { TokenError } from "@nomba/node-sdk";
import { nomba } from "../src/nomba.js";

try {
  const balance = await nomba.accounts.getParentBalance();
  console.log(`Ezinne Mart's sandbox balance: ₦${balance.amount}`);
} catch (error) {
  if (error instanceof TokenError) {
    console.error(
      "Could not authenticate. Check the credentials in .env and that you are using the sandbox pair."
    );
    process.exitCode = 1;
  } else {
    throw error;
  }
}
