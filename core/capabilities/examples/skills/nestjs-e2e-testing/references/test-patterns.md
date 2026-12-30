# Patterns

A request with sign-in:

```ts
const res = await request(app.getHttpServer())
  .get(`/v1/orders/${order.id}`)
  .set("Authorization", `Bearer ${token}`)
  .expect(200);
expect(res.body).toMatchObject({ id: order.id });
```

- Check the status first, then the fields the case is about, not the whole body.
- A list: check the ids, and the order only if it is promised.
- An error: check the status and the message a client relies on.
