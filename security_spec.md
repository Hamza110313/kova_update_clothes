# KOVA Atelier Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **Identity & RBAC Integrity**: Only verified admin `s.hamza1734@gmail.com` (`request.auth.token.email_verified == true`) is bootstrapped as `admin`. Regular users can create their `/users/{userId}` document strictly with `role == 'customer'` and may never elevate `role` on update.
2. **PII Isolation**: `/users/{userId}`, `/orders/{orderId}`, `/contactMessages/{msgId}`, and `/newsletter/{subId}` contain PII (email, phone, address). Reads/lists are strictly gated to the document owner or `admin`.
3. **Catalog & Store Config Governance**: `/storeConfig/kova-main` and `/products/{productId}` are publicly readable for storefront browsing (`status in ['active', 'archived']`), but writes (`create`, `update`, `delete`) are restricted strictly to `admin`.
4. **Order Integrity**: Customers can create `/orders/{orderId}` only for their own `customerUid == request.auth.uid`, with initial `status == 'confirmed'`, bounded `items` list (`1 <= size <= 30`), and server timestamps. Only `admin` can update fulfillment `status` and `trackingCode`.
5. **Relational Reviews**: `/products/{productId}/reviews/{reviewId}` requires the parent product to exist (`exists(...)`), `authorUid == request.auth.uid`, and `1 <= rating <= 5`.
6. **Strict Timestamp & Key Hygiene**: All writes validate `keys().hasAll(...)` + `keys().hasOnly(...)`, `isValidId(...)`, string `.size()` bounds, bounded lists, and `request.time` for server timestamps.

## 2. The "Dirty Dozen" Attack Payloads
1. **Unverified Admin Email Spoof**: Auth claims `email: "s.hamza1734@gmail.com"` with `email_verified: false` creating `/users/uid` with `role: "admin"` -> **PERMISSION_DENIED**.
2. **Role Self-Elevation on Signup**: Customer creating `/users/{uid}` with `role: "admin"` -> **PERMISSION_DENIED**.
3. **Role Self-Elevation on Update**: Customer updating own `/users/{uid}` changing `role` from `"customer"` to `"admin"` -> **PERMISSION_DENIED**.
4. **Shadow Field Injection on Product**: Payload on `/products/p1` with unknown key `secretCost: 5` -> **PERMISSION_DENIED**.
5. **Non-Admin Product Price Tampering**: Customer updating `/products/p1` price to `0.01` -> **PERMISSION_DENIED**.
6. **Order Status Spoofing on Create**: Customer creating `/orders/o1` with `status: "delivered"` -> **PERMISSION_DENIED**.
7. **Order Total / Owner Spoofing**: Customer creating `/orders/o1` with `customerUid: "other-uid"` -> **PERMISSION_DENIED**.
8. **Cross-User Order Read / Scrape**: Customer A listing `/orders` without `customerUid == auth.uid` -> **PERMISSION_DENIED**.
9. **Oversized Array / Denial of Wallet**: Customer creating `/orders/o1` with 35 items or `/users/{uid}` with 60 wishlistIds -> **PERMISSION_DENIED**.
10. **Orphaned Review Write**: Creating `/products/nonexistent/reviews/r1` -> **PERMISSION_DENIED**.
11. **Out-of-Range Review Rating**: Creating review with `rating: 9` -> **PERMISSION_DENIED**.
12. **Client-Forged Timestamp**: Creating `/orders/o1` with backdated `createdAt` instead of `request.time` -> **PERMISSION_DENIED**.
