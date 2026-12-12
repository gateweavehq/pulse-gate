const action = {
  tool: "payments.send",
  args: { to: "vendor@example.com", amount: 4900, currency: "EUR" },
};

console.log("Example proposal:", action);
console.log("Run npm start to try the local mock approval screen.");
