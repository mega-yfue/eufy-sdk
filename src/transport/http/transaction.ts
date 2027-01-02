/** The `transaction` the app's `Transactions.c()` stamps on a request: the monotonic clock in nanoseconds. */
export const transactionStamp = () => String(process.hrtime.bigint());
