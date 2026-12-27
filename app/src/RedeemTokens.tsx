import { useMemo, useState } from 'react';
import { Text } from 'react-native';

import { api, Vendor } from './api/client';
import { AmountInput, Button, Card, Chips, makeStyles, Result } from './components/ui';
import { isPositiveAmount, sanitizeAmount, trimDecimal } from './format';
import { useThemedStyles } from './theme';
import { useQuote } from './useQuote';
import { PostResult, usePost } from './Wallet';
import { useWallet } from './walletContext';
import { shortfall } from './walletState';

export function RedeemTokens({ vendors }: { vendors: Vendor[] }) {
  const [vendorId, setVendorId] = useState(vendors[0]?.id);
  const [tokens, setTokens] = useState('');
  const vendor = vendors.find((v) => v.id === vendorId);
  const styles = useThemedStyles(makeStyles);
  const wallet = useWallet();
  const post = usePost();

  const key = vendorId && isPositiveAmount(tokens) ? `${vendorId}|${tokens}` : null;
  const { data, error, pending } = useQuote(key, (signal) =>
    api.quoteRedemption(vendorId!, tokens, signal),
  );
  const balance =
    wallet.state.status === 'ready' ? trimDecimal(wallet.state.account.balance) : undefined;
  const missing =
    balance !== undefined && isPositiveAmount(tokens) ? shortfall(balance, tokens) : undefined;
  const options = useMemo(() => vendors.map((v) => ({ value: v.id, label: v.name })), [vendors]);

  return (
    <Card title="Spend tokens on compute">
      <Chips options={options} selected={vendorId} testIDPrefix="vendor" onSelect={(next) => {
          setVendorId(next);
          post.clear();
        }}
      />
      {vendor && (
        <Text style={styles.text}>
          {trimDecimal(vendor.tokens_per_unit)} tokens per {vendor.unit}
        </Text>
      )}
      <AmountInput
        testID="redeem-tokens"
        value={tokens}
        onChangeText={(t) => {
          setTokens(sanitizeAmount(t));
          post.clear();
        }}
        placeholder="Tokens to spend"
      />
      {balance !== undefined && isPositiveAmount(balance) && (
        <Button
          secondary
          testID="redeem-all"
          label={`Use all ${balance} tokens`}
          disabled={post.submitting}
          onPress={() => {
            setTokens(balance);
            post.clear();
          }}
        />
      )}
      <Result
        testID="redeem-result"
        pending={pending}
        error={error}
        text={
          data && `${trimDecimal(data.tokens)} tokens = ${trimDecimal(data.units)} ${data.unit}`
        }
      />
      {missing !== undefined && (
        <Text testID="redeem-shortfall" style={styles.error}>
          {`You have ${balance} tokens, ${missing} short.`}
        </Text>
      )}
      {wallet.state.status === 'ready' && data && !error && (
        <Button
          testID="redeem-submit"
          label={post.submitting ? 'Spending…' : `Spend ${trimDecimal(data.tokens)} tokens`}
          disabled={pending || post.submitting}
          onPress={() =>
            post.run(
              async () => {
                const posted = await wallet.redeem(data.vendor_id, data.tokens);
                setTokens('');
                return posted;
              },
              (p) =>
                `Spent ${trimDecimal(p.tokens.replace(/^-/, ''))} tokens on ` +
                `${trimDecimal(p.units ?? '0')} ${data.unit}`,
            )
          }
        />
      )}
      <PostResult testID="redeem-status" status={post.status} />
    </Card>
  );
}
