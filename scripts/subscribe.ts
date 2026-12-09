import { startSubscription } from "../src/subscriptions.js";

const [customerId, basket, amount] = process.argv.slice(2);

const { id, checkoutLink } = await startSubscription({
  customerId: Number(customerId),
  basket: basket!,
  amount: Number(amount),
});

console.log(`Subscription ${id} created. Pay the first week here:\n  ${checkoutLink}`);
