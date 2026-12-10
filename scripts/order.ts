import { db, row } from "../src/db.js";
import { formatNaira } from "../src/money.js";
import { cancelOrder, type OrderRow, payWithCard, payWithWallet, refundOrder } from "../src/orders.js";

const [command, ...args] = process.argv.slice(2);

switch (command) {
  case "wallet": {
    const [customerId, amount] = args;
    const { reference } = payWithWallet({ customerId: Number(customerId), amount: Number(amount) });
    console.log(`Order ${reference} paid from wallet`);
    break;
  }
  case "card": {
    const [customerId, amount] = args;
    const { reference, checkoutLink } = await payWithCard({ customerId: Number(customerId), amount: Number(amount) });
    console.log(`Order ${reference} created. Pay here:\n  ${checkoutLink}`);
    break;
  }
  case "cancel": {
    console.log(`Order ${args[0]}: ${await cancelOrder(args[0]!)}`);
    break;
  }
  case "refund": {
    const [reference, amount, accountNumber, bankCode] = args;
    const status = await refundOrder(reference!, {
      amount: amount ? Number(amount) : undefined,
      accountNumber,
      bankCode,
    });
    console.log(`Order ${reference}: ${status}`);
    break;
  }
  default: {
    for (const order of row<OrderRow[]>(db.prepare("SELECT * FROM orders ORDER BY created_at").all())) {
      const refunded = order.refunded_kobo ? ` (refunded ${formatNaira(order.refunded_kobo)})` : "";
      console.log(
        `${order.reference}  ${order.payment_method.padEnd(6)} ${formatNaira(order.amount_kobo)}  ${order.status}${refunded}`
      );
    }
  }
}
